import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRepoTaskDefaults } from "../repo-task-defaults";

const DEFAULTS = {
  defaultPriority: "low" as const,
  defaultEffort: "high" as const,
  defaultModel: "claude-opus-5-5",
  defaultLabels: ["a", "b"],
  defaultTokenBudget: 1000,
  defaultCostBudget: 3,
  defaultCreateValidationTask: true,
  defaultAllowSubtasks: true,
  defaultGitMode: "target" as const,
  defaultTargetBranch: "develop",
  defaultAiProviderId: "prov-1",
  defaultTeamId: "team-1",
};

test("omitted fields take the repo defaults", () => {
  const r = applyRepoTaskDefaults({}, DEFAULTS);
  assert.equal(r.priority, "low");
  assert.equal(r.effort, "high");
  assert.equal(r.model, "claude-opus-5-5");
  assert.equal(r.labels, JSON.stringify(["a", "b"]));
  assert.equal(r.tokenBudget, 1000);
  assert.equal(r.costBudget, 3);
  assert.equal(r.createValidationTask, true);
  assert.equal(r.allowSubtasks, true);
  assert.deepEqual([r.pushToMain, r.createPR, r.targetBranch], [false, false, "develop"]);
  assert.equal(r.aiProviderId, "prov-1");
  assert.equal(r.useSmartProvider, false);
  assert.equal(r.teamId, "team-1");
  assert.equal(r.teamFromDefault, true);
});

test("explicit values win, including null/[]/false (a deliberately cleared option)", () => {
  const r = applyRepoTaskDefaults({
    priority: "high", effort: null, model: null, labels: [], tokenBudget: null, costBudget: null,
    createValidationTask: false, allowSubtasks: false, aiProviderId: null, teamId: null,
  }, DEFAULTS);
  assert.equal(r.priority, "high");
  assert.equal(r.effort, null);
  assert.equal(r.model, null);
  assert.equal(r.labels, null);
  assert.equal(r.tokenBudget, null);
  assert.equal(r.costBudget, null);
  assert.equal(r.createValidationTask, false);
  assert.equal(r.allowSubtasks, false);
  assert.equal(r.aiProviderId, null);
  assert.equal(r.teamId, null);
  assert.equal(r.teamFromDefault, false);
});

test("priority null/'' still means 'use the default'", () => {
  assert.equal(applyRepoTaskDefaults({ priority: null }, DEFAULTS).priority, "low");
  assert.equal(applyRepoTaskDefaults({ priority: "" }, DEFAULTS).priority, "low");
});

test("any one git field counts as choosing the after-completion mode", () => {
  const pr = applyRepoTaskDefaults({ createPR: true }, DEFAULTS);
  assert.deepEqual([pr.pushToMain, pr.createPR, pr.targetBranch], [false, true, null]);
  const branch = applyRepoTaskDefaults({ pushToMain: false }, DEFAULTS);
  assert.deepEqual([branch.pushToMain, branch.createPR, branch.targetBranch], [false, false, null]);
});

test("choosing Smart Provider skips the repo's pinned provider", () => {
  const r = applyRepoTaskDefaults({ useSmartProvider: true }, DEFAULTS);
  assert.equal(r.useSmartProvider, true);
  assert.equal(r.aiProviderId, null);
  const repoSmart = applyRepoTaskDefaults({}, { defaultUseSmartProvider: true });
  assert.equal(repoSmart.useSmartProvider, true);
});

test("no repo defaults → the global defaults", () => {
  const r = applyRepoTaskDefaults({}, {});
  assert.equal(r.priority, "normal");
  assert.equal(r.effort, null);
  assert.equal(r.model, null);
  assert.equal(r.labels, null);
  assert.deepEqual([r.pushToMain, r.createPR, r.targetBranch], [false, false, null]);
  assert.equal(r.createValidationTask, false);
  assert.equal(r.allowSubtasks, false);
  assert.equal(r.teamId, null);
});
