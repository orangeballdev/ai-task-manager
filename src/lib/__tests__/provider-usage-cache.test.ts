/**
 * Unit tests for the shared OAuth usage cache: TTL caching, in-flight dedup, rate-limit backoff
 * (Retry-After / reset headers, exponential with jitter), the minimum interval, and that a
 * manual refresh can't get round any of it.
 *
 * Run with:
 *   npx tsx --test src/lib/__tests__/provider-usage-cache.test.ts
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  decisionMetrics,
  getProviderUsage,
  memoryUsageStateStore,
  parseRetryAfterMs,
  rateLimitBackoffMs,
  resetProviderUsageCache,
  rollForwardMetrics,
  upstreamBlockedReason,
  usageFetchConfig,
  type OAuthUsageFetchResult,
  type ProviderUsageState,
  type UsageStateStore,
} from "../provider-usage-cache";
import type { OAuthUsageMetrics } from "../health-check";

process.env.PROVIDER_USAGE_STAGGER_MS = "0";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-20T12:00:00Z");

function metrics(five: number, seven: number, resetsAt = T0 + HOUR): OAuthUsageMetrics {
  const resets_at = new Date(resetsAt).toISOString();
  return { five_hour: { utilization: five, resets_at }, seven_day: { utilization: seven, resets_at } };
}

let now: number;
let calls: number;
let responses: OAuthUsageFetchResult[];
let store: UsageStateStore;

function setup(random = () => 0.5) {
  now = T0;
  calls = 0;
  responses = [];
  store = memoryUsageStateStore();
  resetProviderUsageCache({
    store,
    now: () => now,
    random,
    fetcher: async () => {
      calls++;
      return responses.shift() ?? { metrics: metrics(10, 20), rateLimited: false };
    },
  });
}

const ok = (m = metrics(10, 20)): OAuthUsageFetchResult => ({ metrics: m, rateLimited: false });
const limited = (retryAfterMs: number | null = null): OAuthUsageFetchResult => ({ metrics: null, rateLimited: true, retryAfterMs, status: 429 });

describe("getProviderUsage — caching", () => {
  beforeEach(() => setup());

  it("serves fresh figures from the cache within the TTL", async () => {
    const first = await getProviderUsage("p1", "tok");
    assert.equal(first.fetched, true);
    now += 4 * MIN;
    const second = await getProviderUsage("p1", "tok");
    assert.equal(second.fetched, false);
    assert.equal(calls, 1);
    assert.equal(second.metrics?.five_hour.utilization, 10);
    assert.equal(second.fetchedAt, new Date(T0).toISOString());
  });

  it("refetches once the TTL has passed", async () => {
    await getProviderUsage("p1", "tok");
    now += usageFetchConfig().ttlMs + 1;
    responses.push(ok(metrics(30, 40)));
    const snap = await getProviderUsage("p1", "tok");
    assert.equal(calls, 2);
    assert.equal(snap.metrics?.five_hour.utilization, 30);
  });

  it("keeps a separate cache per provider", async () => {
    await getProviderUsage("p1", "tok");
    await getProviderUsage("p2", "tok2");
    assert.equal(calls, 2);
  });

  it("reports when the next refresh is due", async () => {
    const snap = await getProviderUsage("p1", "tok");
    assert.equal(snap.nextRefreshAt, new Date(T0 + usageFetchConfig().ttlMs).toISOString());
  });

  it("cacheOnly never goes upstream", async () => {
    const snap = await getProviderUsage("p1", "tok", { cacheOnly: true });
    assert.equal(calls, 0);
    assert.equal(snap.metrics, null);
  });

  it("a shorter maxAge asks again, but not inside the minimum interval", async () => {
    await getProviderUsage("p1", "tok");
    now += 30_000;
    await getProviderUsage("p1", "tok", { maxAgeMs: 10_000 });
    assert.equal(calls, 1, "within the minimum interval");
    now += MIN;
    await getProviderUsage("p1", "tok", { maxAgeMs: 10_000 });
    assert.equal(calls, 2);
  });
});

describe("getProviderUsage — in-flight dedup", () => {
  beforeEach(() => setup());

  it("shares one upstream call between concurrent callers for the same provider", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    resetProviderUsageCache({
      store,
      now: () => now,
      fetcher: async () => {
        calls++;
        await gate;
        return ok();
      },
    });
    const all = Promise.all([getProviderUsage("p1", "tok"), getProviderUsage("p1", "tok"), getProviderUsage("p1", "tok")]);
    release();
    const results = await all;
    assert.equal(calls, 1);
    for (const r of results) assert.equal(r.metrics?.five_hour.utilization, 10);
  });

  it("does not share calls across different providers", async () => {
    await Promise.all([getProviderUsage("p1", "tok"), getProviderUsage("p2", "tok")]);
    assert.equal(calls, 2);
  });
});

describe("getProviderUsage — rate limits", () => {
  beforeEach(() => setup());

  it("keeps the last known figures and backs off after a 429", async () => {
    await getProviderUsage("p1", "tok");
    now += usageFetchConfig().ttlMs + 1;
    responses.push(limited());
    const snap = await getProviderUsage("p1", "tok");
    assert.equal(snap.rateLimited, true);
    assert.equal(snap.metrics?.five_hour.utilization, 10, "last known figures kept");
    assert.equal(snap.fetchedAt, new Date(T0).toISOString());
    assert.ok(snap.nextRefreshAt && Date.parse(snap.nextRefreshAt) > now);
  });

  it("doesn't ask again before the next allowed time — not even a manual refresh", async () => {
    responses.push(limited(10 * MIN));
    await getProviderUsage("p1", "tok");
    assert.equal(calls, 1);

    now += 5 * MIN;
    await getProviderUsage("p1", "tok");
    await getProviderUsage("p1", "tok", { force: true });
    await getProviderUsage("p1", "tok", { maxAgeMs: 0 });
    assert.equal(calls, 1, "still backing off");

    now += 6 * MIN; // past 10 min + jitter (random 0.5 → +30s)
    const snap = await getProviderUsage("p1", "tok", { force: true });
    assert.equal(calls, 2);
    assert.equal(snap.rateLimited, false);
    assert.equal(snap.metrics?.five_hour.utilization, 10);
  });

  it("honours Retry-After when it's given", async () => {
    responses.push(limited(20 * MIN));
    const snap = await getProviderUsage("p1", "tok");
    const wait = Date.parse(snap.nextRefreshAt!) - now;
    assert.ok(wait >= 20 * MIN && wait <= 20 * MIN + 30_000, `wait ${wait}`);
  });

  it("doubles the backoff on consecutive 429s and resets it after a success", async () => {
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      responses.push(limited());
      const snap = await getProviderUsage("p1", "tok");
      const wait = Date.parse(snap.nextRefreshAt!) - now;
      waits.push(wait);
      now += wait;
    }
    assert.ok(waits[1] > waits[0] && waits[2] > waits[1], `waits ${waits}`);
    const state = (await store.load("p1")) as ProviderUsageState;
    assert.equal(state.rateLimitCount, 3);

    responses.push(ok());
    await getProviderUsage("p1", "tok");
    const after = (await store.load("p1")) as ProviderUsageState;
    assert.equal(after.rateLimitCount, 0);
    assert.equal(after.nextAllowedAt, null);
  });

  it("waits a while after a non-429 failure too, keeping the figures", async () => {
    await getProviderUsage("p1", "tok");
    now += usageFetchConfig().ttlMs + 1;
    responses.push({ metrics: null, rateLimited: false, status: 500 });
    const snap = await getProviderUsage("p1", "tok");
    assert.equal(snap.lastError, "HTTP 500");
    assert.equal(snap.metrics?.five_hour.utilization, 10);
    now += 30_000;
    await getProviderUsage("p1", "tok", { force: true });
    assert.equal(calls, 2);
  });

  it("shares backoff state across processes through the store", async () => {
    responses.push(limited(10 * MIN));
    await getProviderUsage("p1", "tok");
    // A second process: same store, its own in-memory state.
    resetProviderUsageCache({ store, now: () => now, fetcher: async () => { calls++; return ok(); } });
    await getProviderUsage("p1", "tok", { force: true });
    assert.equal(calls, 1);
  });
});

describe("rateLimitBackoffMs", () => {
  const config = { backoffBaseMs: MIN, backoffMaxMs: HOUR, minIntervalMs: MIN };

  it("grows exponentially with equal jitter", () => {
    assert.equal(rateLimitBackoffMs(1, null, config, () => 0), MIN); // 30s floored to the min interval
    assert.equal(rateLimitBackoffMs(1, null, config, () => 1), MIN);
    assert.equal(rateLimitBackoffMs(3, null, config, () => 0), 2 * MIN);
    assert.equal(rateLimitBackoffMs(3, null, config, () => 1), 4 * MIN);
  });

  it("is capped", () => {
    assert.equal(rateLimitBackoffMs(20, null, config, () => 1), HOUR);
    assert.equal(rateLimitBackoffMs(1, 10 * HOUR, config, () => 0), HOUR);
  });

  it("uses the server's wait when given, never below the minimum interval", () => {
    assert.equal(rateLimitBackoffMs(5, 5 * MIN, config, () => 0), 5 * MIN);
    assert.equal(rateLimitBackoffMs(5, 1000, config, () => 0), MIN);
  });
});

describe("parseRetryAfterMs", () => {
  const now = T0;

  it("reads Retry-After in seconds", () => {
    assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "120" }), now), 120_000);
  });

  it("reads Retry-After as an HTTP date", () => {
    const h = new Headers({ "retry-after": new Date(now + 90_000).toUTCString() });
    assert.equal(parseRetryAfterMs(h, now), 90_000);
  });

  it("reads Anthropic reset headers (ISO) and takes the latest", () => {
    const h = new Headers({
      "anthropic-ratelimit-requests-reset": new Date(now + 60_000).toISOString(),
      "anthropic-ratelimit-tokens-reset": new Date(now + 180_000).toISOString(),
    });
    assert.equal(parseRetryAfterMs(h, now), 180_000);
  });

  it("reads x-ratelimit-reset as epoch seconds or a delta", () => {
    assert.equal(parseRetryAfterMs(new Headers({ "x-ratelimit-reset": String((now + 300_000) / 1000) }), now), 300_000);
    assert.equal(parseRetryAfterMs(new Headers({ "x-ratelimit-reset": "45" }), now), 45_000);
  });

  it("returns null when nothing usable is there", () => {
    assert.equal(parseRetryAfterMs(new Headers({}), now), null);
    assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "soon" }), now), null);
  });
});

describe("upstreamBlockedReason", () => {
  const config = usageFetchConfig();
  const base: ProviderUsageState = {
    metrics: metrics(1, 2),
    fetchedAt: new Date(T0).toISOString(),
    lastAttemptAt: new Date(T0).toISOString(),
    nextAllowedAt: null,
    rateLimitCount: 0,
    rateLimited: false,
    lastError: null,
  };

  it("fresh beats everything except force", () => {
    assert.equal(upstreamBlockedReason(base, T0 + MIN * 2, config), "fresh");
    assert.equal(upstreamBlockedReason(base, T0 + MIN * 2, config, { force: true }), null);
  });

  it("force still respects the minimum interval and the backoff", () => {
    assert.equal(upstreamBlockedReason(base, T0 + 10_000, config, { force: true }), "min-interval");
    const backing = { ...base, nextAllowedAt: new Date(T0 + HOUR).toISOString() };
    assert.equal(upstreamBlockedReason(backing, T0 + 10 * MIN, config, { force: true }), "backoff");
  });
});

describe("decisionMetrics", () => {
  const config = { maxStaleMs: HOUR };

  it("passes recent figures through", () => {
    const m = metrics(50, 60, T0 + 2 * HOUR);
    assert.equal(decisionMetrics({ metrics: m, fetchedAt: new Date(T0).toISOString() }, T0 + MIN, config), m);
  });

  it("drops figures older than the max-stale limit", () => {
    const m = metrics(50, 60, T0 + 5 * HOUR);
    assert.equal(decisionMetrics({ metrics: m, fetchedAt: new Date(T0).toISOString() }, T0 + 2 * HOUR, config), null);
  });

  it("reads a window that has reset since as 0%", () => {
    const m = metrics(100, 100, T0 + 10 * MIN);
    const out = decisionMetrics({ metrics: m, fetchedAt: new Date(T0).toISOString() }, T0 + 20 * MIN, config);
    assert.equal(out?.five_hour.utilization, 0);
    assert.equal(out?.seven_day.utilization, 0);
  });

  it("rollForwardMetrics leaves unexpired windows alone", () => {
    const m = metrics(70, 80, T0 + HOUR);
    assert.equal(rollForwardMetrics(m, T0), m);
  });
});
