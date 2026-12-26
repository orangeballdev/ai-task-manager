import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChangesSummary, displayChangesSummary } from "../changes-summary";

test("PR tasks keep the PR heading", () => {
  const s = buildChangesSummary("Fix bug", "agent/x", true);
  assert.match(s, /^# PR: Fix bug/);
});

test("branch-only tasks are headed Branch, not PR", () => {
  const s = buildChangesSummary("Fix bug", "main", false);
  assert.match(s, /^# Branch: Fix bug/);
  assert.doesNotMatch(s, /\bPR\b/);
});

test("legacy PR summaries are reworded when the task has no PR", () => {
  const legacy = buildChangesSummary("Fix bug", "main", true);
  const shown = displayChangesSummary(legacy, false)!;
  assert.match(shown, /^# Branch: Fix bug/);
  assert.doesNotMatch(shown, /\bPR\b/);
});

test("summaries name the app, not a provider, including ones stored under the old name", () => {
  for (const isPR of [true, false]) {
    const current = buildChangesSummary("Fix bug", "agent/x", isPR);
    assert.match(current, /by AI Task Manager\./);
    const legacy = current.replace("AI Task Manager", "Claude Task Manager");
    assert.equal(displayChangesSummary(legacy, isPR), current);
    assert.doesNotMatch(displayChangesSummary(legacy, false)!, /Claude/);
  }
});

test("a task title that mentions the old name is left alone", () => {
  const s = buildChangesSummary("Rename Claude Task Manager", "agent/x", true);
  assert.match(displayChangesSummary(s, true)!, /^# PR: Rename Claude Task Manager\n/);
});

test("summaries are left alone when the task has a PR", () => {
  const legacy = buildChangesSummary("Fix bug", "agent/x", true);
  assert.equal(displayChangesSummary(legacy, true), legacy);
  assert.equal(displayChangesSummary(null, false), null);
});
