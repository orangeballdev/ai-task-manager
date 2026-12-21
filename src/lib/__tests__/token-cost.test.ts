import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CostMeter,
  calculateCost,
  estimateRunCost,
  findPricing,
  fromOpenAIUsage,
  requestCost,
  usageCost,
} from "../token-cost";
import { CliUsageTracker, modelUsageTotals } from "../providers/cli-usage";

const close = (actual: number | null, expected: number) => {
  assert.notEqual(actual, null);
  assert.ok(Math.abs((actual as number) - expected) < 1e-9, `${actual} ≠ ${expected}`);
};

describe("pricing table", () => {
  it("prices current Claude models at Anthropic's list rates, cache included", () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, 1.25x / 2x cache writes.
    close(usageCost("claude-opus-5-5", {
      inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheCreationTokens: 1_000_000,
    }), 4 + 20 + 0.2 + 5);
    // The 1-hour part of the cache writes is priced at 2x input.
    close(usageCost("claude-sonnet-5-5", { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 1_000_000, cacheCreation1hTokens: 400_000 }), 0.6 * 2.5 + 0.4 * 4);
    close(usageCost("claude-fable-5-2", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }), 0.2);
    // Opus 5.6 / Sonnet 5.6 keep their predecessors' prices.
    const all = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 };
    close(usageCost("claude-opus-5-6", all), 4 + 20 + 0.2);
    close(usageCost("claude-sonnet-5-6", all), 2 + 10 + 0.1);
  });

  it("matches what Claude Code itself charged for a real run", () => {
    // modelUsage of a real `claude -p` run on Haiku 5.5 (costUSD 0.0037057).
    close(usageCost("claude-haiku-5-5", {
      inputTokens: 1198, outputTokens: 120, cacheReadTokens: 58250, cacheCreationTokens: 14717, cacheCreation1hTokens: 14717,
    }), 0.0037057);
  });

  it("uses the long-context tier per request only", () => {
    const big = { inputTokens: 1000, outputTokens: 1_000_000, cacheReadTokens: 150_000 };
    // Haiku 5.5 above 100K prompt tokens: $0.50 in / $2.50 out / $0.05 cache read.
    close(requestCost("claude-haiku-5-5", big), (1000 * 0.5 + 1_000_000 * 2.5 + 150_000 * 0.05) / 1e6);
    // A summed figure can't tell, so it stays at the base rates.
    close(usageCost("claude-haiku-5-5", big), (1000 * 0.1 + 1_000_000 * 0.5 + 150_000 * 0.01) / 1e6);
    close(requestCost("gpt-5.5", { inputTokens: 300_000, outputTokens: 0 }), 300_000 * 10 / 1e6);
    close(requestCost("gpt-5.5", { inputTokens: 200_000, outputTokens: 0 }), 200_000 * 5 / 1e6);
  });

  it("prices OpenAI cached input at the cached rate", () => {
    const u = fromOpenAIUsage(1_000_000, 800_000, 0);
    assert.deepEqual(u, { inputTokens: 200_000, outputTokens: 0, cacheReadTokens: 800_000 });
    close(usageCost("gpt-4.1", u), 0.2 * 2 + 0.8 * 0.5);
  });

  it("knows every OpenAI model the dropdown offers, except o4-mini (no longer listed)", () => {
    for (const id of ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "o3", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4", "gpt-5.3-codex"]) {
      assert.ok(findPricing(id), id);
    }
    assert.equal(findPricing("o4-mini"), null);
  });

  it("never lends a newer model's price to an older ID", () => {
    assert.equal(findPricing("claude-opus-5"), null);
    assert.ok(findPricing("gpt-4o-2024-08-06"));
    assert.ok(findPricing("claude-opus-5-5[1m]"));
  });

  it("bills nothing for subscription CLIs but estimates them at API prices", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0 };
    assert.equal(calculateCost("claude-opus-5-5", "cli", u), null);
    assert.equal(calculateCost("gpt-5.5", "codex-cli", u), null);
    assert.deepEqual(estimateRunCost("gpt-5.5", "codex-cli", u), { cost: 5, atApiPricing: true });
    assert.deepEqual(estimateRunCost("claude-opus-5-5", "api", u), { cost: 4, atApiPricing: false });
    assert.deepEqual(estimateRunCost("claude-opus-5-5", "api", u, 1.5), { cost: 1.5, atApiPricing: false });
  });
});

describe("CostMeter", () => {
  it("sums usage and prices each request on its own tier", () => {
    const m = new CostMeter();
    m.add("claude-haiku-5-5", { inputTokens: 50_000, outputTokens: 0 });
    m.add("claude-haiku-5-5", { inputTokens: 150_000, outputTokens: 0 });
    assert.equal(m.usage.inputTokens, 200_000);
    close(m.cost, (50_000 * 0.1 + 150_000 * 0.5) / 1e6);
  });

  it("reports no cost rather than a partial one when a model has no price", () => {
    const m = new CostMeter();
    m.add("claude-opus-5-5", { inputTokens: 10, outputTokens: 10 });
    m.add("some-unknown-model", { inputTokens: 10, outputTokens: 10 });
    assert.equal(m.cost, null);
  });
});

describe("Claude CLI usage", () => {
  // Shape of a real stream: one assistant event per content block, same usage repeated.
  const usage = (input: number, out: number, read: number, write: number) => ({
    input_tokens: input, output_tokens: out, cache_read_input_tokens: read, cache_creation_input_tokens: write,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: write },
  });

  it("counts each response once, not once per content block", () => {
    const t = new CliUsageTracker("claude-haiku-5-5");
    assert.equal(t.assistant("msg_1", "claude-haiku-5-5", usage(2, 8, 21832, 14586)), true);
    assert.equal(t.assistant("msg_1", "claude-haiku-5-5", usage(2, 8, 21832, 14586)), false);
    t.assistant("msg_2", "claude-haiku-5-5", usage(2, 3, 36418, 131));
    const { usage: u } = t.current();
    assert.equal(u.inputTokens, 4);
    assert.equal(u.outputTokens, 11);
    assert.equal(u.cacheReadTokens, 58250);
    assert.equal(u.cacheCreationTokens, 14717);
  });

  it("takes the result's per-model totals, which include background calls", () => {
    const t = new CliUsageTracker("claude-haiku-5-5");
    t.assistant("msg_1", "claude-haiku-5-5", usage(2, 8, 21832, 14586));
    t.result(usage(4, 103, 58250, 14717), {
      "claude-haiku-5-5": {
        inputTokens: 1198, outputTokens: 120, cacheReadInputTokens: 58250, cacheCreationInputTokens: 14717,
        cacheCreationEphemeral1hInputTokens: 14717, costUSD: 0.0037057,
      },
    });
    const { usage: u, costUsd } = t.current();
    assert.equal(u.inputTokens, 1198);
    assert.equal(u.outputTokens, 120);
    close(costUsd, 0.0037057);
  });

  it("prices models from our table, falling back to the CLI's own cost where it can't", () => {
    const { usage: u, costUsd } = modelUsageTotals({
      "claude-opus-5-5": { inputTokens: 1_000_000, outputTokens: 0, costUSD: 999 },
      "claude-haiku-4-5": { inputTokens: 10, outputTokens: 10, costUSD: 0.25 },
    });
    assert.equal(u.inputTokens, 1_000_010);
    close(costUsd, 4 + 0.25);
    assert.equal(modelUsageTotals({ "mystery-model": { inputTokens: 5 } }).costUsd, null);
  });
});
