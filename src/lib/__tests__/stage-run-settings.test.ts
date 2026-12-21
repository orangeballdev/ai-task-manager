/**
 * Per-stage effort and model tier for team pipelines (src/lib/stage-run-settings.ts,
 * src/lib/model-tiers.ts).
 *
 *   npx tsx --test src/lib/__tests__/stage-run-settings.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  defaultTierModels,
  effectiveTierModels,
  parseTierModels,
  serializeTierModels,
  validateTierModels,
} from "../model-tiers";
import { describeStageRun, fitEffortToProvider, resolveStageRun, type ResolveStageRunInput } from "../stage-run-settings";

const CLAUDE_CLI = effectiveTierModels({ type: "cli" });
const CODEX = effectiveTierModels({ type: "codex-cli" });

function claude(overrides: Partial<ResolveStageRunInput> = {}): ResolveStageRunInput {
  return {
    providerType: "cli",
    providerName: "Claude Max",
    tierModels: CLAUDE_CLI.map,
    tierSource: CLAUDE_CLI.source,
    member: {},
    ...overrides,
  };
}

describe("tier mapping per connection", () => {
  it("suggests stock models per provider type, from the smart picker's tier table", () => {
    assert.deepEqual(defaultTierModels("cli"), { fast: "claude-haiku-5-5", balanced: "claude-sonnet-5-6", strong: "claude-opus-5-6" });
    assert.deepEqual(defaultTierModels("api"), defaultTierModels("cli"));
    assert.deepEqual(defaultTierModels("codex-cli"), { fast: "gpt-5.6-luna", balanced: "gpt-5.6-terra", strong: "gpt-5.6-sol" });
    assert.deepEqual(defaultTierModels("openai"), { fast: "gpt-4.1-mini", balanced: "gpt-4.1", strong: "o3" });
  });

  it("uses a connection's saved mapping over the suggestion", () => {
    const r = effectiveTierModels({ type: "cli", tierModels: JSON.stringify({ fast: "claude-sonnet-5-6" }) });
    assert.equal(r.source, "connection");
    assert.deepEqual(r.map, { fast: "claude-sonnet-5-6" });
  });

  it("gives gateway / self-hosted connections no built-in mapping", () => {
    assert.deepEqual(effectiveTierModels({ type: "openai", baseUrl: "http://localhost:11434/v1" }), { map: {}, source: null });
    assert.deepEqual(effectiveTierModels({ type: "api", model: "my-proxy-alias" }), { map: {}, source: null });
    assert.equal(effectiveTierModels({ type: "api", model: "claude-opus-5-6" }).source, "built-in");
  });

  it("validates, parses and serializes the stored JSON", () => {
    assert.deepEqual(validateTierModels({ fast: " gpt-4.1-mini ", strong: "" }), { ok: true, map: { fast: "gpt-4.1-mini" } });
    assert.deepEqual(validateTierModels(null), { ok: true, map: null });
    assert.equal(validateTierModels({ turbo: "x" }).ok, false);
    assert.equal(validateTierModels({ fast: 3 }).ok, false);
    assert.equal(validateTierModels(["fast"]).ok, false);
    assert.equal(serializeTierModels({}), null);
    assert.deepEqual(parseTierModels(serializeTierModels({ balanced: "gpt-4.1" })), { balanced: "gpt-4.1" });
    assert.equal(parseTierModels("not json"), null);
  });
});

describe("resolveStageRun — model", () => {
  it("inherits the task's / connection's model when the stage sets nothing", () => {
    const s = resolveStageRun(claude({ connectionModel: "claude-sonnet-5-6" }));
    assert.equal(s.model, "claude-sonnet-5-6");
    assert.equal(s.modelSource, "default");
    assert.match(s.modelReason, /inherited/);
    const none = resolveStageRun(claude());
    assert.equal(none.model, undefined);
  });

  it("maps the stage's tier through a Claude connection", () => {
    const s = resolveStageRun(claude({ member: { modelTier: "fast" }, connectionModel: "claude-opus-5-6" }));
    assert.equal(s.model, "claude-haiku-5-5");
    assert.equal(s.modelSource, "tier");
    assert.equal(s.modelTier, "fast");
    assert.match(s.modelReason, /tier "Fast"/);
  });

  it("maps the same tier through a Codex connection to a Codex model", () => {
    const s = resolveStageRun({ providerType: "codex-cli", tierModels: CODEX.map, tierSource: CODEX.source, member: { modelTier: "fast" } });
    assert.equal(s.model, "gpt-5.6-luna");
    assert.equal(s.modelSource, "tier");
  });

  it("maps through an OpenAI connection's own saved mapping", () => {
    const conn = effectiveTierModels({ type: "openai", tierModels: JSON.stringify({ strong: "o3", fast: "gpt-4o-mini" }) });
    const s = resolveStageRun({ providerType: "openai", providerName: "OpenAI", tierModels: conn.map, tierSource: conn.source, member: { modelTier: "fast" } });
    assert.equal(s.model, "gpt-4o-mini");
    assert.match(s.modelReason, /connection "OpenAI"'s tier mapping/);
  });

  it("falls back to the default model, with a note, when the connection has no mapping for the tier", () => {
    const conn = effectiveTierModels({ type: "openai", baseUrl: "http://gateway", model: "llama-70b" });
    const s = resolveStageRun({
      providerType: "openai", providerName: "Gateway", connectionModel: "llama-70b",
      tierModels: conn.map, tierSource: conn.source, member: { modelTier: "strong" },
    });
    assert.equal(s.model, "llama-70b");
    assert.equal(s.modelSource, "tier-fallback");
    assert.match(s.modelReason, /no mapping.*fell back/);
    assert.equal(s.notes.length, 1);
    assert.match(s.notes[0], /no model mapped to the "Strong" tier/);
    // A partial saved mapping falls back for the missing tier only.
    const partial = effectiveTierModels({ type: "cli", tierModels: JSON.stringify({ strong: "claude-fable-5-2" }) });
    const fast = resolveStageRun(claude({ tierModels: partial.map, tierSource: partial.source, member: { modelTier: "fast" } }));
    assert.equal(fast.modelSource, "tier-fallback");
    assert.equal(fast.model, undefined);
  });

  it("lets a model pinned on the task win over the stage's tier", () => {
    const s = resolveStageRun(claude({ taskModel: "claude-opus-5-6", member: { modelTier: "fast" } }));
    assert.equal(s.model, "claude-opus-5-6");
    assert.equal(s.modelSource, "task");
    assert.match(s.modelReason, /pinned on the task \(wins over the stage's "Fast" tier\)/);
  });

  it("prefers the stage's tier to the smart picker's per-role model", () => {
    const tiered = resolveStageRun(claude({ member: { modelTier: "fast" }, smartPick: { model: "claude-opus-5-6", role: "planning" } }));
    assert.equal(tiered.model, "claude-haiku-5-5");
    const smart = resolveStageRun(claude({ smartPick: { model: "claude-sonnet-5-6", role: "light" } }));
    assert.equal(smart.model, "claude-sonnet-5-6");
    assert.equal(smart.modelSource, "smart");
  });
});

describe("resolveStageRun — effort", () => {
  it("inherits the task's effort when the stage sets none", () => {
    const s = resolveStageRun(claude({ taskEffort: "high" }));
    assert.equal(s.effort, "high");
    assert.equal(s.effortSource, "inherited");
    const none = resolveStageRun(claude());
    assert.equal(none.effort, undefined);
    assert.equal(none.effortSource, "default");
  });

  it("uses the stage's override for that stage only", () => {
    const s = resolveStageRun(claude({ taskEffort: "high", member: { effort: "low" } }));
    assert.equal(s.effort, "low");
    assert.equal(s.effortSource, "stage");
    assert.match(s.effortReason, /stage override/);
    // A stage override beats the task's smart pick too.
    const overSmart = resolveStageRun(claude({ member: { effort: "max" }, smartPick: { effort: "medium" } }));
    assert.equal(overSmart.effort, "max");
  });

  it("uses the picker's level for a stage set to smart effort", () => {
    const s = resolveStageRun(claude({ taskEffort: "high", member: { effort: "smart" }, smartPick: { effort: "low", role: "light" } }));
    assert.equal(s.effort, "low");
    assert.equal(s.effortSource, "stage-smart");
  });

  it("clamps to the closest level Codex supports and says so", () => {
    const s = resolveStageRun({ providerType: "codex-cli", tierModels: CODEX.map, tierSource: CODEX.source, member: { effort: "max" } });
    assert.equal(s.effort, "high");
    assert.equal(s.requestedEffort, "max");
    assert.match(s.notes.join(" "), /Codex has no "max" effort.*"high"/);
  });

  it("drops effort, with a note, where the provider or model can't take it", () => {
    assert.deepEqual(fitEffortToProvider("cli", "claude-opus-5-6", "xhigh"), { effort: "xhigh" });
    const openai = fitEffortToProvider("openai", "gpt-4.1", "high");
    assert.equal(openai.effort, undefined);
    assert.match(openai.note!, /OpenAI connections don't take an effort setting/);
    const old = fitEffortToProvider("api", "claude-haiku-4-5", "low");
    assert.equal(old.effort, undefined);
    assert.match(old.note!, /doesn't take an effort setting/);
  });

  it("describes the decision in one log line", () => {
    const line = describeStageRun(resolveStageRun(claude({ taskEffort: "high", member: { effort: "low", modelTier: "fast" } })));
    assert.match(line, /model claude-haiku-5-5 \(stage tier "Fast" → built-in cli mapping\) @ low effort \(stage override\)/);
  });
});
