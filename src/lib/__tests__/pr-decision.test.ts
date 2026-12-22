/**
 * Unit tests for decidePrAction — the worker's "open a PR for this repo?" decision —
 * and decidePushAction — its "push this repo's branch at all?" decision.
 *
 * Run with:
 *   npx tsx --test src/lib/__tests__/pr-decision.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { decidePrAction, decidePushAction, type PrDecisionInput, type PushDecisionInput } from "../pr-decision";

const base: PrDecisionInput = {
  createPR: true,
  workOnExistingBranch: false,
  hasToken: true,
  hadChanges: true,
  commitsAheadOfBase: 2,
};

describe("decidePrAction", () => {
  it("creates a PR when requested and the branch has commits", () => {
    assert.deepEqual(decidePrAction(base), { action: "create" });
  });

  it("skips when the task didn't ask for a PR", () => {
    assert.equal(decidePrAction({ ...base, createPR: false }).action, "skip");
  });

  it("skips for tasks that push straight to an existing branch", () => {
    assert.equal(decidePrAction({ ...base, workOnExistingBranch: true }).action, "skip");
  });

  it("errors (rather than silently skipping) when no token is configured", () => {
    const d = decidePrAction({ ...base, hasToken: false });
    assert.equal(d.action, "error");
  });

  it("still opens the PR on a retry whose commits were pushed by an earlier run", () => {
    // This run made no new commits, but the branch is ahead of base — the previous
    // run pushed and then failed to open the PR.
    assert.deepEqual(decidePrAction({ ...base, hadChanges: false, commitsAheadOfBase: 3 }), { action: "create" });
  });

  it("reports no_changes when the branch is level with base", () => {
    assert.deepEqual(decidePrAction({ ...base, hadChanges: false, commitsAheadOfBase: 0 }), { action: "no_changes" });
  });

  it("does not require a token when there's nothing to open a PR for", () => {
    assert.deepEqual(decidePrAction({ ...base, hasToken: false, hadChanges: false, commitsAheadOfBase: 0 }), { action: "no_changes" });
  });

  it("falls back to this run's changes when the base comparison is unavailable", () => {
    assert.deepEqual(decidePrAction({ ...base, commitsAheadOfBase: null }), { action: "create" });
    assert.deepEqual(decidePrAction({ ...base, hadChanges: false, commitsAheadOfBase: null }), { action: "no_changes" });
  });
});

describe("decidePushAction", () => {
  // A fresh agent branch after a run that changed nothing (e.g. a daily health check).
  const nothing: PushDecisionInput = {
    workOnExistingBranch: false,
    hadChanges: false,
    baselineCaptured: true,
    commitsAheadOfBase: 0,
    branchOnRemote: false,
  };

  it("skips a new agent branch with no changes and nothing beyond its base", () => {
    assert.equal(decidePushAction(nothing).action, "skip");
  });

  it("pushes when the final commit step committed uncommitted changes", () => {
    // commitAll found a dirty tree → hadChanges; the base count isn't even needed.
    assert.equal(decidePushAction({ ...nothing, hadChanges: true, commitsAheadOfBase: null }).action, "push");
    assert.equal(decidePushAction({ ...nothing, hadChanges: true, commitsAheadOfBase: 1 }).action, "push");
  });

  it("pushes commits the agent made itself during the run", () => {
    // HEAD moved since the baseline → hadChanges, even with a clean tree at the end.
    assert.equal(decidePushAction({ ...nothing, hadChanges: true, commitsAheadOfBase: 3 }).action, "push");
  });

  it("pushes unpushed commits an earlier run or retry left behind", () => {
    // Nothing new this run, but the branch is ahead of its base and not on origin.
    assert.equal(decidePushAction({ ...nothing, commitsAheadOfBase: 2, branchOnRemote: false }).action, "push");
  });

  it("pushes a branch already on origin (e.g. pushed earlier without a PR)", () => {
    assert.equal(decidePushAction({ ...nothing, branchOnRemote: true }).action, "push");
    assert.equal(decidePushAction({ ...nothing, commitsAheadOfBase: 1, branchOnRemote: true }).action, "push");
  });

  it("pushes when the comparison with the base fails", () => {
    assert.equal(decidePushAction({ ...nothing, commitsAheadOfBase: null }).action, "push");
  });

  it("pushes when it can't tell whether the branch is on origin", () => {
    assert.equal(decidePushAction({ ...nothing, branchOnRemote: null }).action, "push");
  });

  it("pushes when no pre-run baseline was captured, so hadChanges is uncertain", () => {
    assert.equal(decidePushAction({ ...nothing, baselineCaptured: false }).action, "push");
  });

  it("always pushes tasks that work on an existing branch", () => {
    assert.equal(decidePushAction({ ...nothing, workOnExistingBranch: true }).action, "push");
    assert.equal(decidePushAction({ ...nothing, workOnExistingBranch: true, hadChanges: true }).action, "push");
  });

  it("decides each repository on its own: only the one with changes is pushed", () => {
    const repos: Record<string, PushDecisionInput> = {
      api: { ...nothing, hadChanges: true, commitsAheadOfBase: 1 },
      web: nothing,
      docs: nothing,
    };
    const actions = Object.fromEntries(Object.entries(repos).map(([alias, input]) => [alias, decidePushAction(input).action]));
    assert.deepEqual(actions, { api: "push", web: "skip", docs: "skip" });
  });

  it("agrees with decidePrAction: a skipped push is never a PR that should have been opened", () => {
    const pr = decidePrAction({ createPR: true, workOnExistingBranch: false, hasToken: true, hadChanges: false, commitsAheadOfBase: 0 });
    assert.equal(pr.action, "no_changes");
    assert.equal(decidePushAction(nothing).action, "skip");
  });
});
