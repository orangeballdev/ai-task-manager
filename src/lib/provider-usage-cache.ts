/**
 * One shared, rate-limit-aware cache in front of Anthropic's OAuth usage endpoint
 * (`/api/oauth/usage`) — the figures behind the 5-hour / 7-day bars, the usage cap and the
 * smart provider picker.
 *
 * Why it exists: that endpoint rate-limits hard (429), and it used to be called from five
 * places with no shared memory between them — every health-check run (one per open browser
 * tab per interval, plus every "Check now"), the worker's credential refresh (twice per
 * provider), the smart picker and usage cap (per task pick-up, cached only for a minute in
 * that process), and throttle re-validation (every minute per throttled provider). A 429 was
 * simply retried by the next caller, which kept the account rate-limited and the figures stale.
 *
 * Now every caller goes through `getProviderUsage()`:
 *   - figures are cached per provider for a TTL, in the DB (Setting `provider_usage_state:<id>`)
 *     so the Next.js server and the worker share one cache and one backoff;
 *   - concurrent requests for the same provider share one in-flight upstream call;
 *   - there's a minimum gap between upstream attempts per provider (cross-process too: the
 *     attempt time is written before the call), and a process-wide gap between upstream calls
 *     for *different* providers, so a full health run doesn't fire them all at once;
 *   - a 429 records the next allowed fetch time — from Retry-After / reset headers when present,
 *     otherwise exponential backoff with jitter — and nothing (manual refresh included) asks
 *     again before it. Callers get the last known figures in the meantime.
 *
 * Config (environment, read on each call):
 *   PROVIDER_USAGE_TTL_SECONDS            cache lifetime of fresh figures (default 300)
 *   PROVIDER_USAGE_MIN_INTERVAL_SECONDS   minimum gap between attempts per provider, also for
 *                                         manual refreshes (default 60)
 *   PROVIDER_USAGE_BACKOFF_BASE_SECONDS   first backoff after a 429 without headers (default 60)
 *   PROVIDER_USAGE_BACKOFF_MAX_SECONDS    backoff ceiling, also caps Retry-After (default 3600)
 *   PROVIDER_USAGE_ERROR_RETRY_SECONDS    wait after a non-429 failure (default 120)
 *   PROVIDER_USAGE_MAX_STALE_SECONDS      how old figures may be and still drive decisions
 *                                         (usage cap, smart picker) (default 3600)
 *   PROVIDER_USAGE_STAGGER_MS             gap between upstream calls for different providers
 *                                         in one process (default 1500)
 */
import { httpFetch } from "./http-fetch";
import type { OAuthUsageMetrics } from "./health-check";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const STATE_KEY_PREFIX = "provider_usage_state:";

// ---------------------------------------------------------------------------------------------
// Config

export interface UsageFetchConfig {
  ttlMs: number;
  minIntervalMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  errorRetryMs: number;
  maxStaleMs: number;
  staggerMs: number;
}

function envSeconds(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw != null && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function usageFetchConfig(): UsageFetchConfig {
  return {
    ttlMs: envSeconds("PROVIDER_USAGE_TTL_SECONDS", 300) * 1000,
    minIntervalMs: envSeconds("PROVIDER_USAGE_MIN_INTERVAL_SECONDS", 60) * 1000,
    backoffBaseMs: envSeconds("PROVIDER_USAGE_BACKOFF_BASE_SECONDS", 60) * 1000,
    backoffMaxMs: envSeconds("PROVIDER_USAGE_BACKOFF_MAX_SECONDS", 3600) * 1000,
    errorRetryMs: envSeconds("PROVIDER_USAGE_ERROR_RETRY_SECONDS", 120) * 1000,
    maxStaleMs: envSeconds("PROVIDER_USAGE_MAX_STALE_SECONDS", 3600) * 1000,
    staggerMs: envSeconds("PROVIDER_USAGE_STAGGER_MS", 1500),
  };
}

// ---------------------------------------------------------------------------------------------
// The upstream call

export type OAuthUsageFetchResult =
  | { metrics: OAuthUsageMetrics; rateLimited: false }
  | { metrics: null; rateLimited: boolean; retryAfterMs?: number | null; status?: number };

/**
 * How long a 429 asks us to wait, from its headers: `Retry-After` (seconds or an HTTP date),
 * or a reset header (`anthropic-ratelimit-*-reset` as an ISO date or epoch seconds,
 * `x-ratelimit-reset` / `ratelimit-reset` as seconds-from-now or epoch seconds).
 * Null when there's nothing usable.
 */
export function parseRetryAfterMs(headers: Headers, now: number = Date.now()): number | null {
  const fromValue = (raw: string | null, smallIsDelta: boolean): number | null => {
    if (!raw) return null;
    const v = raw.trim();
    if (/^\d+(\.\d+)?$/.test(v)) {
      const n = Number(v);
      // Epoch seconds look like 1.7e9; anything far smaller is a delta in seconds.
      if (n > 1e9) return Math.max(0, n * 1000 - now);
      return smallIsDelta ? n * 1000 : null;
    }
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : Math.max(0, t - now);
  };

  const retryAfter = fromValue(headers.get("retry-after"), true);
  if (retryAfter != null) return retryAfter;

  const resets: number[] = [];
  headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if ((k.startsWith("anthropic-ratelimit-") && k.endsWith("-reset")) || k === "x-ratelimit-reset" || k === "ratelimit-reset") {
      const ms = fromValue(value, true);
      if (ms != null) resets.push(ms);
    }
  });
  // Several limits can report a reset; we're blocked until the latest of them.
  return resets.length ? Math.max(...resets) : null;
}

/** One raw request to the usage endpoint. Never throws. Use `getProviderUsage()` instead. */
export async function fetchOAuthUsage(accessToken: string): Promise<OAuthUsageFetchResult> {
  try {
    const res = await httpFetch(USAGE_URL, {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 429) {
      return { metrics: null, rateLimited: true, retryAfterMs: parseRetryAfterMs(res.headers), status: 429 };
    }
    if (!res.ok) return { metrics: null, rateLimited: false, status: res.status };
    return { metrics: (await res.json()) as OAuthUsageMetrics, rateLimited: false };
  } catch {
    return { metrics: null, rateLimited: false };
  }
}

// ---------------------------------------------------------------------------------------------
// Backoff

/**
 * Delay before the next attempt after `failures` consecutive 429s (1 = the first). Honours a
 * server-supplied wait when there is one (plus a little jitter so processes don't line up),
 * otherwise doubles from the base with "equal jitter": half fixed, half random.
 */
export function rateLimitBackoffMs(
  failures: number,
  retryAfterMs: number | null | undefined,
  config: Pick<UsageFetchConfig, "backoffBaseMs" | "backoffMaxMs" | "minIntervalMs"> = usageFetchConfig(),
  random: () => number = Math.random,
): number {
  if (retryAfterMs != null && retryAfterMs >= 0) {
    const jittered = retryAfterMs + Math.min(30_000, retryAfterMs * 0.1) * random();
    return Math.min(config.backoffMaxMs, Math.max(config.minIntervalMs, jittered));
  }
  const exp = config.backoffBaseMs * 2 ** Math.max(0, failures - 1);
  const capped = Math.min(config.backoffMaxMs, exp);
  return Math.max(config.minIntervalMs, Math.round(capped / 2 + (capped / 2) * random()));
}

// ---------------------------------------------------------------------------------------------
// Persistent per-provider state

export interface ProviderUsageState {
  metrics: OAuthUsageMetrics | null;
  /** ISO: when `metrics` were fetched. */
  fetchedAt: string | null;
  /** ISO: when we last asked upstream (success or not). */
  lastAttemptAt: string | null;
  /** ISO: no upstream request before this (backoff after a 429 / error). */
  nextAllowedAt: string | null;
  /** Consecutive 429s since the last success. */
  rateLimitCount: number;
  /** The last attempt was a 429. */
  rateLimited: boolean;
  /** The last attempt failed some other way (HTTP status, or "network"). */
  lastError: string | null;
}

export interface UsageStateStore {
  load(providerId: string): Promise<ProviderUsageState | null>;
  save(providerId: string, state: ProviderUsageState): Promise<void>;
  loadAll(): Promise<Map<string, ProviderUsageState>>;
}

const EMPTY_STATE: ProviderUsageState = {
  metrics: null,
  fetchedAt: null,
  lastAttemptAt: null,
  nextAllowedAt: null,
  rateLimitCount: 0,
  rateLimited: false,
  lastError: null,
};

export function memoryUsageStateStore(): UsageStateStore {
  const map = new Map<string, ProviderUsageState>();
  return {
    async load(id) {
      return map.get(id) ?? null;
    },
    async save(id, state) {
      map.set(id, state);
    },
    async loadAll() {
      return new Map(map);
    },
  };
}

/**
 * Settings-table store shared by the web server and the worker. A DB hiccup falls back to this
 * process's own copy rather than failing the lookup.
 */
function prismaUsageStateStore(): UsageStateStore {
  const local = memoryUsageStateStore();
  // Loaded on first use so this module (and its tests) don't open the database on import.
  const db = async () => (await import("@/lib/db")).prisma;
  const parse = (value: string | undefined | null): ProviderUsageState | null => {
    if (!value) return null;
    try {
      return { ...EMPTY_STATE, ...(JSON.parse(value) as Partial<ProviderUsageState>) };
    } catch {
      return null;
    }
  };
  return {
    async load(id) {
      try {
        const row = await (await db()).setting.findUnique({ where: { key: STATE_KEY_PREFIX + id } });
        return parse(row?.value) ?? (await local.load(id));
      } catch {
        return local.load(id);
      }
    },
    async save(id, state) {
      await local.save(id, state);
      const key = STATE_KEY_PREFIX + id;
      const value = JSON.stringify(state);
      try {
        await (await db()).setting.upsert({ where: { key }, create: { key, value }, update: { value } });
      } catch { /* the local copy still holds it */ }
    },
    async loadAll() {
      try {
        const rows = (await (await db()).setting.findMany({ where: { key: { startsWith: STATE_KEY_PREFIX } } })) as { key: string; value: string }[];
        const out = new Map<string, ProviderUsageState>();
        for (const r of rows) {
          const s = parse(r.value);
          if (s) out.set(r.key.slice(STATE_KEY_PREFIX.length), s);
        }
        return out;
      } catch {
        return local.loadAll();
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The cache

export type UsageFetcher = (accessToken: string) => Promise<OAuthUsageFetchResult>;

let store: UsageStateStore = prismaUsageStateStore();
let fetcher: UsageFetcher = fetchOAuthUsage;
let clock: () => number = () => Date.now();
let random: () => number = Math.random;
const inFlight = new Map<string, Promise<ProviderUsageSnapshot>>();
// Process-wide queue that spaces upstream calls for different providers apart.
let upstreamQueue: Promise<unknown> = Promise.resolve();
let lastUpstreamAt = 0;

/** Tests: swap the store / fetcher / clock and forget everything in flight. */
export function resetProviderUsageCache(opts: {
  store?: UsageStateStore;
  fetcher?: UsageFetcher;
  now?: () => number;
  random?: () => number;
} = {}): void {
  store = opts.store ?? memoryUsageStateStore();
  fetcher = opts.fetcher ?? fetchOAuthUsage;
  clock = opts.now ?? (() => Date.now());
  random = opts.random ?? Math.random;
  inFlight.clear();
  upstreamQueue = Promise.resolve();
  lastUpstreamAt = 0;
}

export interface ProviderUsageSnapshot {
  /** Last known figures (possibly stale — see `fetchedAt`), or null if we never got any. */
  metrics: OAuthUsageMetrics | null;
  /** ISO: when `metrics` were fetched. */
  fetchedAt: string | null;
  /** The most recent upstream attempt was rate limited. */
  rateLimited: boolean;
  /** The most recent upstream attempt failed some other way. */
  lastError: string | null;
  /** ISO: the earliest time new figures will be fetched (end of TTL or of the backoff). */
  nextRefreshAt: string | null;
  /** True when this call made an upstream request. */
  fetched: boolean;
}

export interface GetProviderUsageOptions {
  /**
   * Accept cached figures up to this age (default: the TTL). Lower it for decisions that need
   * fresher data; it still never bypasses the backoff or the minimum interval.
   */
  maxAgeMs?: number;
  /** Manual refresh: ignore the TTL, but still respect the backoff and the minimum interval. */
  force?: boolean;
  /** Never go upstream; just report what's cached. */
  cacheOnly?: boolean;
}

function iso(ms: number | null): string | null {
  return ms == null ? null : new Date(ms).toISOString();
}

function ms(isoValue: string | null | undefined): number | null {
  if (!isoValue) return null;
  const t = Date.parse(isoValue);
  return Number.isNaN(t) ? null : t;
}

/** When the next upstream fetch will be allowed / due for this state. */
export function nextRefreshTime(state: ProviderUsageState, config: UsageFetchConfig = usageFetchConfig()): number | null {
  const candidates: number[] = [];
  const fetched = ms(state.fetchedAt);
  const attempted = ms(state.lastAttemptAt);
  const allowed = ms(state.nextAllowedAt);
  if (fetched != null) candidates.push(fetched + config.ttlMs);
  if (attempted != null) candidates.push(attempted + config.minIntervalMs);
  if (allowed != null) candidates.push(allowed);
  return candidates.length ? Math.max(...candidates) : null;
}

export function snapshotOf(state: ProviderUsageState, fetched = false, config: UsageFetchConfig = usageFetchConfig()): ProviderUsageSnapshot {
  return {
    metrics: state.metrics,
    fetchedAt: state.fetchedAt,
    rateLimited: state.rateLimited,
    lastError: state.lastError,
    nextRefreshAt: iso(nextRefreshTime(state, config)),
    fetched,
  };
}

/** Why an upstream call may not be made right now, or null when it may. Pure. */
export function upstreamBlockedReason(
  state: ProviderUsageState,
  now: number,
  config: UsageFetchConfig,
  opts: GetProviderUsageOptions = {},
): "fresh" | "backoff" | "min-interval" | "cache-only" | null {
  if (opts.cacheOnly) return "cache-only";
  const fetched = ms(state.fetchedAt);
  const maxAge = opts.maxAgeMs ?? config.ttlMs;
  if (!opts.force && state.metrics && fetched != null && now - fetched < maxAge) return "fresh";
  const allowed = ms(state.nextAllowedAt);
  if (allowed != null && now < allowed) return "backoff";
  const attempted = ms(state.lastAttemptAt);
  if (attempted != null && now - attempted < config.minIntervalMs) return "min-interval";
  return null;
}

async function spacedUpstream<T>(fn: () => Promise<T>, staggerMs: number): Promise<T> {
  const run = upstreamQueue.then(async () => {
    const wait = lastUpstreamAt + staggerMs - clock();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastUpstreamAt = clock();
  });
  upstreamQueue = run.catch(() => {});
  await run;
  return fn();
}

/**
 * Usage figures for a Claude subscription connection: cached when fresh enough, fetched when
 * stale and allowed, and the last known figures (flagged) when the upstream is backing us off.
 */
export function getProviderUsage(
  providerId: string,
  accessToken: string,
  opts: GetProviderUsageOptions = {},
): Promise<ProviderUsageSnapshot> {
  // Same provider, same moment: share the call. (A cache-only read never needs to wait for it.)
  const existing = inFlight.get(providerId);
  if (existing && !opts.cacheOnly) return existing;

  const work = async (): Promise<ProviderUsageSnapshot> => {
    const config = usageFetchConfig();
    const state: ProviderUsageState = { ...EMPTY_STATE, ...((await store.load(providerId)) ?? {}) };
    if (upstreamBlockedReason(state, clock(), config, opts)) return snapshotOf(state, false, config);

    // Claim the attempt before going out, so the other process sees it and holds off.
    const claimed: ProviderUsageState = { ...state, lastAttemptAt: iso(clock()) };
    await store.save(providerId, claimed);

    const result = await spacedUpstream(() => fetcher(accessToken), config.staggerMs);
    const now = clock();
    let next: ProviderUsageState;
    if (result.metrics) {
      next = {
        ...claimed,
        metrics: result.metrics,
        fetchedAt: iso(now),
        lastAttemptAt: iso(now),
        nextAllowedAt: null,
        rateLimitCount: 0,
        rateLimited: false,
        lastError: null,
      };
    } else if (result.rateLimited) {
      const failures = claimed.rateLimitCount + 1;
      const delay = rateLimitBackoffMs(failures, "retryAfterMs" in result ? result.retryAfterMs : null, config, random);
      next = {
        ...claimed,
        lastAttemptAt: iso(now),
        nextAllowedAt: iso(now + delay),
        rateLimitCount: failures,
        rateLimited: true,
        lastError: null,
      };
    } else {
      const status = "status" in result && result.status ? `HTTP ${result.status}` : "network";
      next = {
        ...claimed,
        lastAttemptAt: iso(now),
        nextAllowedAt: iso(now + Math.max(config.minIntervalMs, config.errorRetryMs)),
        rateLimited: false,
        lastError: status,
      };
    }
    await store.save(providerId, next);
    return snapshotOf(next, true, config);
  };

  if (opts.cacheOnly) return work();
  // Cleared as part of the run itself, so a caller that awaited it and asks again straight
  // away reads the store rather than this finished promise.
  const slot: { run?: Promise<ProviderUsageSnapshot> } = {};
  slot.run = (async () => {
    try {
      return await work();
    } finally {
      if (inFlight.get(providerId) === slot.run) inFlight.delete(providerId);
    }
  })();
  inFlight.set(providerId, slot.run);
  return slot.run;
}

/** Everything cached, by provider id (for display — never goes upstream). */
export async function cachedProviderUsage(): Promise<Map<string, ProviderUsageSnapshot>> {
  const config = usageFetchConfig();
  const all = await store.loadAll();
  return new Map([...all].map(([id, s]) => [id, snapshotOf(s, false, config)]));
}

/**
 * Stale-while-revalidate: refresh whichever of these providers are past their TTL, one after
 * another (the upstream queue spaces them apart), without making the caller wait.
 */
export function refreshProviderUsageInBackground(providers: { id: string; accessToken: string | null }[]): void {
  const due = providers.filter((p): p is { id: string; accessToken: string } => !!p.accessToken);
  if (due.length === 0) return;
  void (async () => {
    for (const p of due) {
      await getProviderUsage(p.id, p.accessToken).catch(() => null);
    }
  })();
}

/**
 * Figures fit to base a decision on (usage cap, smart picker, skipping a liveness probe): null
 * when there are none or they're older than the max-stale limit. A window whose reset time has
 * passed since the figures were taken has started over, so its utilisation is read as 0 —
 * otherwise a stale "100%" would keep a connection parked after its window renewed.
 */
export function decisionMetrics(
  snapshot: Pick<ProviderUsageSnapshot, "metrics" | "fetchedAt"> | null | undefined,
  now: number = Date.now(),
  config: Pick<UsageFetchConfig, "maxStaleMs"> = usageFetchConfig(),
): OAuthUsageMetrics | null {
  if (!snapshot?.metrics) return null;
  const fetched = ms(snapshot.fetchedAt);
  if (fetched == null || now - fetched > config.maxStaleMs) return null;
  return rollForwardMetrics(snapshot.metrics, now);
}

/** Zero the utilisation of any window whose reset time is already past. Pure. */
export function rollForwardMetrics(metrics: OAuthUsageMetrics, now: number = Date.now()): OAuthUsageMetrics {
  const roll = <W extends { utilization: number; resets_at: string } | undefined>(w: W): W => {
    if (!w?.resets_at) return w;
    const t = Date.parse(w.resets_at);
    return !Number.isNaN(t) && t <= now ? ({ ...w, utilization: 0 } as W) : w;
  };
  const five = roll(metrics.five_hour);
  const seven = roll(metrics.seven_day);
  if (five === metrics.five_hour && seven === metrics.seven_day) return metrics;
  return { ...metrics, five_hour: five, seven_day: seven };
}
