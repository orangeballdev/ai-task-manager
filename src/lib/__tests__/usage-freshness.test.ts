/**
 * How the provider health modal words the age of usage figures, and the app's own per-provider
 * usage totals shown beside them.
 *
 * Run with:
 *   npx tsx --test src/lib/__tests__/usage-freshness.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { describeUsageFreshness, formatAgo, formatIn, STALE_USAGE_WARN_MS } from "../usage-freshness";
import { localProviderUsage, totalsFromGroup } from "../local-provider-usage";

const MIN = 60_000;
const NOW = Date.parse("2026-12-20T12:00:00Z");
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

describe("describeUsageFreshness", () => {
  it("is a quiet note when the figures are only a few minutes old, even if rate limited", () => {
    const out = describeUsageFreshness(
      { hasMetrics: true, usageMetricsAt: at(-4 * MIN), usageRateLimited: true, usageNextRefreshAt: at(3 * MIN) },
      NOW,
    );
    assert.equal(out?.tone, "muted");
    assert.equal(out?.text, "Updated 4 min ago · next update in 3 min");
    assert.doesNotMatch(out!.text, /rate limit|couldn't/i);
  });

  it("warns once the figures are genuinely old, saying why and when it'll retry", () => {
    const out = describeUsageFreshness(
      { hasMetrics: true, usageMetricsAt: at(-2 * 60 * MIN), usageRateLimited: true, usageNextRefreshAt: at(10 * MIN) },
      NOW,
    );
    assert.equal(out?.tone, "warn");
    assert.match(out!.text, /^Figures from 2 h ago/);
    assert.match(out!.text, /limiting how often/);
    assert.match(out!.text, /Next attempt in 10 min\.$/);
  });

  it("warns about old figures without blaming a rate limit when there wasn't one", () => {
    const out = describeUsageFreshness({ hasMetrics: true, usageMetricsAt: at(-STALE_USAGE_WARN_MS - MIN) }, NOW);
    assert.equal(out?.tone, "warn");
    assert.doesNotMatch(out!.text, /limiting/);
  });

  it("explains missing figures while rate limited", () => {
    const out = describeUsageFreshness({ hasMetrics: false, usageRateLimited: true, usageNextRefreshAt: at(5 * MIN) }, NOW);
    assert.equal(out?.tone, "warn");
    assert.match(out!.text, /aren't available yet.*Next attempt in 5 min\./);
  });

  it("says nothing when there's nothing to say", () => {
    assert.equal(describeUsageFreshness({ hasMetrics: false }, NOW), null);
  });

  it("drops a next-refresh time that has already passed", () => {
    const out = describeUsageFreshness({ hasMetrics: true, usageMetricsAt: at(-MIN), usageNextRefreshAt: at(-1000) }, NOW);
    assert.equal(out?.text, "Updated 1 min ago");
  });
});

describe("formatAgo / formatIn", () => {
  it("formats relative times", () => {
    assert.equal(formatAgo(10_000), "just now");
    assert.equal(formatAgo(90 * MIN), "2 h ago");
    assert.equal(formatAgo(3 * 24 * 60 * MIN), "3 days ago");
    assert.equal(formatIn(30_000), "in under a minute");
    assert.equal(formatIn(90 * MIN), "in 1.5 h");
    assert.equal(formatIn(0), null);
  });
});

describe("localProviderUsage", () => {
  it("sums task tokens and cost per provider for both windows", async () => {
    const queries: { gte: Date }[] = [];
    const client = {
      task: {
        groupBy: async (args: { where: { updatedAt: { gte: Date } } }) => {
          queries.push({ gte: args.where.updatedAt.gte });
          const fiveHour = NOW - args.where.updatedAt.gte.getTime() < 6 * 60 * MIN;
          return [
            {
              aiProviderId: "p1",
              _count: { _all: fiveHour ? 1 : 3 },
              _sum: { inputTokens: 100, outputTokens: 50, cacheReadTokens: null, cacheCreationTokens: 5, estimatedCost: fiveHour ? 0.5 : 2 },
            },
          ];
        },
      },
    };
    const out = await localProviderUsage(client, new Date(NOW));
    assert.equal(queries.length, 2);
    assert.equal(out.p1.fiveHour?.tasks, 1);
    assert.equal(out.p1.sevenDay?.tasks, 3);
    assert.equal(out.p1.sevenDay?.estimatedCost, 2);
    assert.equal(out.p1.fiveHour?.cacheReadTokens, 0);
  });

  it("keeps an unknown cost as null rather than $0", () => {
    const t = totalsFromGroup({
      aiProviderId: "p1",
      _count: { _all: 1 },
      _sum: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, estimatedCost: null },
    });
    assert.equal(t.estimatedCost, null);
  });
});
