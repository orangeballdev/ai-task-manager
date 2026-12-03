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
  describeSmartPlan,
  executionPhasePrompt,
  parseSmartModelSettings,
  readSavedSmartPlan,
  serializeSmartPlan,
  smartPlanFingerprint,
  pickTeamStage,
  planSmartRun,
  SMART_PLAN_MAX_CHARS,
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
  it("is off by default and splits by default once on", () => {
    assert.deepEqual(parseSmartModelSettings(undefined, undefined), { enabled: false, splitPlanning: true });
    assert.deepEqual(parseSmartModelSettings("true", null), { enabled: true, splitPlanning: true });
    assert.deepEqual(parseSmartModelSettings("true", "false"), { enabled: true, splitPlanning: false });
  });
});

describe("classifyTask", () => {
  it("rates a short typo fix as trivial", () => {
    assert.equal(classifyTask({ title: "Fix typo", description: "Fix the typo in the README heading" }).complexity, "trivial");
  });

  it("rates a long multi-requirement feature as complex", () => {
    const c = classifyTask({ title: "Export plugins", description: LONG_FEATURE, repoCount: 2 });
    assert.equal(c.complexity, "complex");
    assert.ok(c.reasons.length > 0);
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
  const base = { providerType: "cli", splitPlanning: true, allowSplit: true };

  it("runs a trivial task in one phase on the light model at low effort", () => {
    const plan = planSmartRun({ ...base, classification: of("trivial") });
    assert.deepEqual(plan.phases, [{ kind: "execute", model: "claude-haiku-5-5", effort: "low" }]);
  });

  it("splits a complex task: strong planner, cheaper executor", () => {
    const plan = planSmartRun({ ...base, classification: of("complex") });
    assert.equal(plan.phases.length, 2);
    assert.deepEqual(plan.phases[0], { kind: "plan", model: "claude-opus-5-5", effort: "xhigh" });
    assert.deepEqual(plan.phases[1], { kind: "execute", model: "claude-sonnet-5-5", effort: "high" });
  });

  it("doesn't split when the split is off, not allowed, or a plan already exists", () => {
    assert.equal(planSmartRun({ ...base, splitPlanning: false, classification: of("complex") }).phases.length, 1);
    assert.equal(planSmartRun({ ...base, allowSplit: false, classification: of("complex") }).phases.length, 1);
    const resumed = planSmartRun({ ...base, hasExistingPlan: true, classification: of("complex") });
    assert.equal(resumed.phases.length, 1);
    assert.equal(resumed.phases[0].kind, "execute");
  });

  it("keeps an explicit task model and never splits", () => {
    const plan = planSmartRun({ ...base, taskModel: "claude-fable-5-2", classification: of("complex") });
    assert.equal(plan.phases.length, 1);
    assert.equal(plan.phases[0].model, undefined);
    assert.equal(plan.phases[0].effort, "high");
  });

  it("keeps an explicit effort for every phase", () => {
    const plan = planSmartRun({ ...base, taskEffort: "max", classification: of("standard") });
    assert.ok(plan.phases.every((p) => p.effort === "max"));
    assert.equal(plan.phases.length, 2);
  });

  it("leaves a connection pinned to a custom model alone", () => {
    const plan = planSmartRun({ ...base, connectionModel: "my-proxy-model", classification: of("complex") });
    assert.equal(plan.phases.length, 1);
    assert.equal(plan.phases[0].model, undefined);
    assert.match(plan.notes.join(" "), /custom model/);
  });

  it("uses the provider's own model family", () => {
    assert.equal(planSmartRun({ ...base, providerType: "codex-cli", classification: of("trivial") }).phases[0].model, "gpt-5.6-luna");
    assert.equal(planSmartRun({ ...base, providerType: "openai", classification: of("standard"), splitPlanning: false }).phases[0].model, "gpt-4.1");
  });

  it("describes the decision in one line", () => {
    const line = describeSmartPlan(planSmartRun({ ...base, classification: of("complex") }));
    assert.match(line, /plan with claude-opus-5-5 @ xhigh effort, then execute with claude-sonnet-5-5 @ high effort/);
  });
});

describe("canSwapModel", () => {
  it("allows unpinned or stock-pinned connections only", () => {
    assert.equal(canSwapModel("cli", null), true);
    assert.equal(canSwapModel("cli", "claude-opus-5-5"), true);
    assert.equal(canSwapModel("cli", "bedrock-custom"), false);
    assert.equal(canSwapModel("codex-cli", "gpt-5.6-sol"), true);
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
    const common = { classification: of("standard"), providerType: "cli" };
    assert.equal(pickTeamStage({ ...common, memberName: "Planner" }).model, "claude-opus-5-5");
    assert.equal(pickTeamStage({ ...common, memberName: "Developer" }).model, "claude-sonnet-5-5");
    assert.equal(pickTeamStage({ ...common, memberName: "Docs" }).model, "claude-haiku-5-5");
    assert.equal(pickTeamStage({ ...common, memberName: "Reviewer" }).model, "claude-opus-5-5");
  });

  it("respects an explicit task model", () => {
    const pick = pickTeamStage({ classification: of("complex"), providerType: "cli", memberName: "Planner", taskModel: "claude-sonnet-5-5" });
    assert.equal(pick.model, undefined);
  });
});

describe("executionPhasePrompt", () => {
  it("carries the plan and truncates a huge one", () => {
    assert.match(executionPhasePrompt("1. Edit foo.ts"), /1\. Edit foo\.ts/);
    const huge = executionPhasePrompt("x".repeat(SMART_PLAN_MAX_CHARS + 100));
    assert.match(huge, /plan truncated/);
  });
});

describe("saved plans", () => {
  it("are reused only for the same request", () => {
    const fp = smartPlanFingerprint("Add export", "ctx");
    const file = serializeSmartPlan("1. Do it", fp);
    assert.equal(readSavedSmartPlan(file, fp), "1. Do it");
    assert.equal(readSavedSmartPlan(file, smartPlanFingerprint("Add export", "ctx\n## Follow-up")), "");
    assert.equal(readSavedSmartPlan("no header", fp), "");
    assert.equal(readSavedSmartPlan(undefined, fp), "");
  });
});
