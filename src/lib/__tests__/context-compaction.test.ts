import { test } from "node:test";
import assert from "node:assert/strict";
import {
  codexCompactArgs,
  compactionThreshold,
  contextWindowFor,
  describeCompactionPlan,
  formatCompactedContext,
  shouldCompact,
  DEFAULT_CONTEXT_WINDOW,
  MIN_TURNS_BETWEEN_COMPACTIONS,
} from "../context-compaction";

test("context windows per model, with prefixes and dates stripped", () => {
  assert.equal(contextWindowFor("claude-opus-5-5"), 1_000_000);
  assert.equal(contextWindowFor("claude-sonnet-5-5"), 1_000_000);
  assert.equal(contextWindowFor("claude-fable-5-2"), 1_000_000);
  assert.equal(contextWindowFor("claude-haiku-5-5"), 1_000_000);
  assert.equal(contextWindowFor("claude-haiku-4-5"), 200_000);
  assert.equal(contextWindowFor("claude-haiku-4-5-20251001"), 200_000);
  assert.equal(contextWindowFor("claude-opus-4-5-20251101"), 200_000);
  assert.equal(contextWindowFor("claude-sonnet-4"), 200_000);
  assert.equal(contextWindowFor("claude-opus-4-6"), 1_000_000);
  assert.equal(contextWindowFor("claude-3-5-sonnet-20241022"), 200_000);
  assert.equal(contextWindowFor("us.anthropic.claude-opus-5-5"), 1_000_000);
  assert.equal(contextWindowFor("gpt-4o"), 128_000);
  assert.equal(contextWindowFor("gpt-4o-mini"), 128_000);
  assert.equal(contextWindowFor("gpt-4.1-mini"), 1_047_576);
  assert.equal(contextWindowFor("o3"), 200_000);
  assert.equal(contextWindowFor("o4-mini"), 200_000);
  assert.equal(contextWindowFor("gpt-5.6-sol"), 400_000);
  assert.equal(contextWindowFor("gpt-5.3-codex"), 400_000);
  assert.equal(contextWindowFor("openrouter/meta-llama/llama-3.1-70b"), 128_000);
});

test("unknown or missing models get the default window", () => {
  assert.equal(contextWindowFor("my-local-model"), DEFAULT_CONTEXT_WINDOW);
  assert.equal(contextWindowFor(""), DEFAULT_CONTEXT_WINDOW);
  assert.equal(contextWindowFor(undefined), DEFAULT_CONTEXT_WINDOW);
});

test("threshold is the user's window, capped by the model's own window", () => {
  // 1M model, 400k setting → 85% of 400k.
  assert.equal(compactionThreshold({ window: 400_000, model: "claude-opus-5-5", outputReserve: 64_000 }), 340_000);
  // 128k model: the setting can't exceed the model.
  assert.equal(compactionThreshold({ window: 400_000, model: "gpt-4o", outputReserve: 8096 }), 108_800);
  // "off" → only the model's own limit.
  assert.equal(compactionThreshold({ window: null, model: "gpt-5.5" }), 340_000);
  // A large output cap on a 200k window leaves room for the response.
  assert.equal(compactionThreshold({ window: 400_000, model: "claude-haiku-4-5", outputReserve: 64_000 }), 132_000);
  // Unknown model → default window.
  assert.equal(compactionThreshold({ window: 400_000, model: "local" }), Math.floor(DEFAULT_CONTEXT_WINDOW * 0.85));
});

test("small windows still compact", () => {
  const t = compactionThreshold({ window: 100_000, model: "gpt-4", outputReserve: 8096 });
  assert.ok(t < 8_192, `threshold ${t} must fit an 8k window`);
});

test("shouldCompact waits for the threshold and spaces compactions out", () => {
  assert.equal(shouldCompact({ promptTokens: 100, threshold: 1000, turnsSinceCompaction: 10 }), false);
  assert.equal(shouldCompact({ promptTokens: 1000, threshold: 1000, turnsSinceCompaction: MIN_TURNS_BETWEEN_COMPACTIONS }), true);
  assert.equal(shouldCompact({ promptTokens: 5000, threshold: 1000, turnsSinceCompaction: 1 }), false);
});

test("codex gets a compact limit below its model's window, nothing when off", () => {
  assert.deepEqual(codexCompactArgs(300_000, "gpt-5.6-sol"), ["--config", "model_auto_compact_token_limit=300000"]);
  assert.deepEqual(codexCompactArgs(1_000_000, "gpt-5.6-sol"), ["--config", "model_auto_compact_token_limit=360000"]);
  assert.deepEqual(codexCompactArgs(null, "gpt-5.6-sol"), []);
});

test("compacted context carries the summary", () => {
  const text = formatCompactedContext("Did X in a.ts", 2);
  assert.match(text, /Did X in a\.ts/);
  assert.match(text, /2 times/);
  assert.match(formatCompactedContext("  ", 1), /summary was empty/);
});

test("plan description per provider type", () => {
  assert.match(describeCompactionPlan("cli", 400_000, "claude-opus-5-5"), /Claude Code compacts at a 400k/);
  assert.match(describeCompactionPlan("cli", null, ""), /Claude Code's default/);
  assert.match(describeCompactionPlan("codex-cli", 400_000, "gpt-5.6-sol"), /Codex compacts at 360k/);
  assert.match(describeCompactionPlan("openai", 400_000, "gpt-4o"), /109k tokens/);
  assert.match(describeCompactionPlan("openai", 400_000, "local-llm"), /assumed/);
  assert.match(describeCompactionPlan("api", 400_000, "claude-opus-5-5"), /340k tokens/);
});
