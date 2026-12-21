/**
 * Unit tests for the Smart Model & Effort Picker (src/lib/smart-model.ts).
 *
 *   npx tsx --test src/lib/__tests__/smart-model.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  canSwapModel,
  classifyMemberRole,
  classifyTask,
  describeSmartPick,
  lightHelperModel,
  parseSmartModelSettings,
  pickTeamStage,
  planSmartRun,
  resolveSmartChoices,
  type Classification,
} from "../smart-model";

const LONG_FEATURE = `Implement a new plugin system for exports. ${"We need to design the architecture carefully, migrate the existing exporters and handle concurrency between workers. ".repeat(20)}
- support CSV
- support JSON
- support XLSX
- add settings page
- add API endpoint
- add docs
- add tests
- add migration`;

const of = (complexity: Classification["complexity"]): Classification => ({ complexity, score: 0, reasons: [] });

describe("parseSmartModelSettings", () => {
  it("is off by default", () => {
    assert.deepEqual(parseSmartModelSettings(undefined), { enabled: false });
    assert.deepEqual(parseSmartModelSettings("false"), { enabled: false });
    assert.deepEqual(parseSmartModelSettings("true"), { enabled: true });
  });
});

describe("resolveSmartChoices", () => {
  it("treats 'smart' as a per-task opt-in for model and effort separately", () => {
    assert.deepEqual(resolveSmartChoices({ model: "smart", effort: "high" }, false), { smartModel: true, smartEffort: false, taskModel: undefined, taskEffort: "high" });
    assert.deepEqual(resolveSmartChoices({ model: "claude-opus-5-6", effort: "smart" }, false), { smartModel: false, smartEffort: true, taskModel: "claude-opus-5-6", taskEffort: undefined });
  });

  it("leaves unset values alone unless the global setting is on", () => {
    assert.deepEqual(resolveSmartChoices({ model: null, effort: null }, false), { smartModel: false, smartEffort: false, taskModel: undefined, taskEffort: undefined });
    assert.deepEqual(resolveSmartChoices({ model: null, effort: null }, true), { smartModel: true, smartEffort: true, taskModel: undefined, taskEffort: undefined });
    assert.equal(resolveSmartChoices({ model: "claude-sonnet-5-6", effort: "low" }, true).smartModel, false);
  });
});

describe("classifyTask", () => {
  it("rates a short typo fix as trivial", () => {
    assert.equal(classifyTask({ title: "Fix typo", description: "Fix the typo in the README heading" }).complexity, "trivial");
  });

  it("doesn't step a short brief down on its own", () => {
    assert.equal(classifyTask({ title: "Fix SPLK-1002 exam", description: "Fix SPLK-1002 exam simulator showing 500 questions instead of 65" }).complexity, "standard");
    assert.equal(classifyTask({ description: "Add practice exams call-to-action to dumps page" }).complexity, "standard");
  });

  it("rates a small change in a longer brief as simple, not trivial", () => {
    const words = "The settings page should keep its layout exactly as it is today with every card in place. ".repeat(3);
    assert.equal(classifyTask({ description: `${words}Change the wording on the save button.` }).complexity, "simple");
  });

  it("rates a long multi-requirement feature as complex", () => {
    const c = classifyTask({ title: "Export plugins", description: LONG_FEATURE, repoCount: 2 });
    assert.equal(c.complexity, "complex");
    assert.ok(c.reasons.length > 0);
  });

  it("doesn't count common words or negated ones as heavy", () => {
    const c = classifyTask({ description: "Implement the auth plugin system schema field. Don't refactor anything." });
    assert.ok(!c.reasons.includes("design/debugging wording"));
  });

  it("doesn't read 'comment' or 'format' as a small change", () => {
    assert.ok(!classifyTask({ description: "Comment-keyword auto-DM for Instagram" }).reasons.includes("small-change wording"));
    assert.ok(!classifyTask({ description: "Support a new export format" }).reasons.includes("small-change wording"));
  });

  it("treats rebase-only runs as simple", () => {
    assert.equal(classifyTask({ description: LONG_FEATURE, isRebaseOnly: true }).complexity, "simple");
  });

  it("bumps a task that already failed", () => {
    const base = classifyTask({ description: "Fix the typo in the README heading" });
    const failed = classifyTask({ description: "Fix the typo in the README heading", failedAttempts: 2 });
    assert.ok(failed.score > base.score);
  });
});

describe("planSmartRun", () => {
  const base = { providerType: "cli", smartModel: true, smartEffort: true };
  const pick = (complexity: Classification["complexity"], extra: Partial<Parameters<typeof planSmartRun>[0]> = {}) =>
    planSmartRun({ ...base, classification: of(complexity), ...extra });

  it("only steps clearly small tasks down", () => {
    assert.deepEqual([pick("trivial").model, pick("trivial").effort], ["claude-haiku-5-5", "low"]);
    assert.deepEqual([pick("simple").model, pick("simple").effort], ["claude-sonnet-5-6", "medium"]);
    assert.deepEqual([pick("standard").model, pick("standard").effort], ["claude-opus-5-6", "medium"]);
    assert.deepEqual([pick("complex").model, pick("complex").effort], ["claude-opus-5-6", "high"]);
  });

  it("only picks what was asked for", () => {
    const effortOnly = pick("complex", { smartModel: false });
    assert.equal(effortOnly.model, undefined);
    assert.equal(effortOnly.effort, "high");
    const modelOnly = pick("trivial", { smartEffort: false });
    assert.equal(modelOnly.model, "claude-haiku-5-5");
    assert.equal(modelOnly.effort, undefined);
  });

  it("leaves a connection pinned to a custom model alone", () => {
    const p = pick("complex", { connectionModel: "my-proxy-model" });
    assert.equal(p.model, undefined);
    assert.match(p.notes.join(" "), /custom model/);
  });

  it("uses the provider's own model family", () => {
    assert.equal(pick("trivial", { providerType: "codex-cli" }).model, "gpt-5.6-luna");
    assert.equal(pick("complex", { providerType: "codex-cli" }).model, "gpt-5.6-sol");
    assert.equal(pick("simple", { providerType: "openai" }).model, "gpt-4.1");
  });

  it("describes the decision in one line", () => {
    assert.match(describeSmartPick(pick("complex")), /complex task → run with claude-opus-5-6 \(picked\) @ high effort \(picked\)/);
    assert.match(describeSmartPick(pick("complex", { smartModel: false }), { model: "claude-sonnet-5-6" }), /run with claude-sonnet-5-6 @ high effort \(picked\)/);
  });
});

describe("canSwapModel", () => {
  it("allows unpinned or stock-pinned connections only", () => {
    assert.equal(canSwapModel("cli", null), true);
    assert.equal(canSwapModel("cli", "claude-opus-5-6"), true);
    assert.equal(canSwapModel("cli", "bedrock-custom"), false);
    assert.equal(canSwapModel("codex-cli", "gpt-5.6-sol"), true);
  });
  it("still treats a connection pinned to a replaced stock model as stock", () => {
    assert.equal(canSwapModel("api", "claude-opus-5-5"), true);
    assert.equal(canSwapModel("cli", "claude-sonnet-5-5"), true);
  });
});

describe("team stages", () => {
  it("classifies member roles from name, then instructions", () => {
    assert.equal(classifyMemberRole("Planner"), "planning");
    assert.equal(classifyMemberRole("Architect"), "planning");
    assert.equal(classifyMemberRole("Code Reviewer"), "review");
    assert.equal(classifyMemberRole("Developer"), "execution");
    assert.equal(classifyMemberRole("Docs Writer"), "light");
    assert.equal(classifyMemberRole("Stage 2", "Review the changes for bugs"), "review");
  });

  it("gives the planner the strong model and a docs member a lighter one", () => {
    const common = { classification: of("standard"), providerType: "cli", smartModel: true, smartEffort: true };
    assert.equal(pickTeamStage({ ...common, memberName: "Planner" }).model, "claude-opus-5-6");
    assert.equal(pickTeamStage({ ...common, memberName: "Developer" }).model, "claude-opus-5-6");
    assert.equal(pickTeamStage({ ...common, memberName: "Docs" }).model, "claude-sonnet-5-6");
    assert.equal(pickTeamStage({ ...common, memberName: "Reviewer" }).model, "claude-opus-5-6");
  });

  it("leaves the model alone when only the effort is smart", () => {
    const pick = pickTeamStage({ classification: of("complex"), providerType: "cli", memberName: "Planner", smartModel: false, smartEffort: true });
    assert.equal(pick.model, undefined);
    assert.equal(pick.effort, "xhigh");
  });
});

describe("lightHelperModel", () => {
  it("uses the provider family's light model unless pinned to a custom one", () => {
    assert.equal(lightHelperModel("cli", null), "claude-haiku-5-5");
    assert.equal(lightHelperModel("api", "claude-opus-5-6"), "claude-haiku-5-5");
    assert.equal(lightHelperModel("codex-cli"), "gpt-5.6-luna");
    assert.equal(lightHelperModel("openai"), "gpt-4.1-mini");
    assert.equal(lightHelperModel("api", "my-gateway-model"), "my-gateway-model");
  });
});
