import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  findCustomPrice,
  parseCustomPricing,
  pricingToRows,
  rowsToPricing,
  serializeCustomPricing,
  validateCustomPricing,
} from "../custom-pricing";
import { CostMeter, calculateCost, estimateRunCost, findPricing, requestCost, usageCost } from "../token-cost";
import { modelUsageTotals } from "../providers/cli-usage";
import { gatewayRowCost } from "../gateway-analytics";

const close = (actual: number | null, expected: number) => {
  assert.notEqual(actual, null);
  assert.ok(Math.abs((actual as number) - expected) < 1e-9, `${actual} ≠ ${expected}`);
};

describe("validateCustomPricing", () => {
  it("accepts the map form and normalises model IDs", () => {
    const r = validateCustomPricing({ " Llama-3[1m] ": { input: 1, output: 2, cacheRead: 0.5 } });
    assert.deepEqual(r, { ok: true, pricing: { "llama-3": { input: 1, output: 2, cacheRead: 0.5 } } });
  });

  it("accepts form rows with numeric strings, ignoring blank cache rates", () => {
    const r = validateCustomPricing([{ model: "m", input: "0.25", output: "1", cacheRead: "", cacheWrite: " " }]);
    assert.deepEqual(r, { ok: true, pricing: { m: { input: 0.25, output: 1 } } });
  });

  it("treats empty input as cleared", () => {
    assert.deepEqual(validateCustomPricing(null), { ok: true, pricing: null });
    assert.deepEqual(validateCustomPricing({}), { ok: true, pricing: null });
    assert.deepEqual(validateCustomPricing([]), { ok: true, pricing: null });
  });

  it("rejects missing, negative or non-numeric rates, missing IDs and duplicates", () => {
    assert.equal(validateCustomPricing([{ model: "m", input: "1" }]).ok, false);
    assert.equal(validateCustomPricing([{ model: "m", input: -1, output: 1 }]).ok, false);
    assert.equal(validateCustomPricing([{ model: "m", input: "abc", output: 1 }]).ok, false);
    assert.equal(validateCustomPricing([{ model: "m", input: 1, output: 1, cacheRead: "x" }]).ok, false);
    assert.equal(validateCustomPricing([{ model: " ", input: 1, output: 1 }]).ok, false);
    assert.equal(validateCustomPricing([{ model: "M", input: 1, output: 1 }, { model: "m", input: 2, output: 2 }]).ok, false);
    assert.equal(validateCustomPricing("not json").ok, false);
    assert.equal(validateCustomPricing(42).ok, false);
  });
});

describe("stored custom pricing", () => {
  it("round-trips through the column and the form rows", () => {
    const pricing = { b: { input: 1, output: 2 }, a: { input: 3, output: 4, cacheWrite: 5 } };
    const stored = serializeCustomPricing(pricing);
    assert.deepEqual(parseCustomPricing(stored), pricing);
    const rows = pricingToRows(parseCustomPricing(stored));
    assert.deepEqual(rows.map((r) => r.model), ["a", "b"]);
    assert.deepEqual(rowsToPricing([...rows, { model: "", input: "", output: "", cacheRead: "", cacheWrite: "" }]), { ok: true, pricing });
    assert.equal(serializeCustomPricing(null), null);
    assert.equal(serializeCustomPricing({}), null);
  });

  it("reads a malformed column as no custom pricing", () => {
    assert.equal(parseCustomPricing("{oops"), null);
    assert.equal(parseCustomPricing('{"m":{"input":-1,"output":1}}'), null);
    assert.equal(parseCustomPricing(null), null);
  });

  it("matches the exact ID first, then a dated/suffixed form, longest key first", () => {
    const pricing = { "my-model": { input: 1, output: 1 }, "my-model-mini": { input: 2, output: 2 } };
    assert.equal(findCustomPrice(pricing, "My-Model")?.input, 1);
    assert.equal(findCustomPrice(pricing, "my-model-mini-2025-01-01")?.input, 2);
    assert.equal(findCustomPrice(pricing, "my-model-2025-01-01")?.input, 1);
    assert.equal(findCustomPrice(pricing, "my-mod"), null);
    assert.equal(findCustomPrice(null, "my-model"), null);
  });
});

describe("costs with custom pricing", () => {
  const custom = { "claude-opus-5-5": { input: 1, output: 2 }, "local-llm": { input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0.7 } };
  const mtok = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheCreationTokens: 1_000_000 };

  it("a custom price beats the built-in table; cache rates default to input", () => {
    close(usageCost("claude-opus-5-5", mtok, custom), 1 + 2 + 1 + 1);
    close(usageCost("local-llm", mtok, custom), 0.5 + 1.5 + 0.1 + 0.7);
    assert.equal(findPricing("claude-opus-5-5", custom)?.input, 1);
  });

  it("models without a custom price keep the built-in price, or none", () => {
    close(usageCost("claude-sonnet-5-5", { inputTokens: 1_000_000, outputTokens: 0 }, custom), 2);
    close(usageCost("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 0 }), 4);
    assert.equal(usageCost("other-llm", mtok, custom), null);
    assert.equal(usageCost("local-llm", mtok), null);
  });

  it("a custom price is flat: no long-context tier", () => {
    const big = { inputTokens: 500_000, outputTokens: 0 };
    close(requestCost("claude-haiku-5-5", big, { "claude-haiku-5-5": { input: 1, output: 1 } }), 0.5);
  });

  it("is used by calculateCost, estimateRunCost and CostMeter", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0 };
    close(calculateCost("local-llm", "openai", u, custom), 0.5);
    assert.equal(calculateCost("local-llm", "cli", u, custom), null);
    assert.deepEqual(estimateRunCost("claude-opus-5-5", "cli", u, undefined, custom), { cost: 1, atApiPricing: true });
    const meter = new CostMeter(custom);
    meter.add("local-llm", u);
    meter.add("claude-sonnet-5-5", u);
    close(meter.cost, 0.5 + 2);
  });

  it("beats the CLI's own costUSD in modelUsageTotals", () => {
    const totals = modelUsageTotals({
      "claude-opus-5-5": { inputTokens: 1_000_000, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 99 },
    } as never, custom);
    close(totals.costUsd, 1);
  });

  it("prices subscription gateway rows with the provider's custom price", () => {
    const row = { estimatedCost: null, providerType: "cli", model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 0 };
    assert.equal(gatewayRowCost(row, custom).estimated, 1);
    assert.equal(gatewayRowCost(row).estimated, 4);
  });
});
