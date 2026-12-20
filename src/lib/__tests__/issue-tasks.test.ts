import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ISSUE_LABEL,
  MAX_ISSUE_TASKS_PER_POLL,
  buildIssueBlockedComment,
  buildIssueOutcomeComment,
  buildIssuePickupComment,
  buildIssueTaskContext,
  buildIssueTaskDescription,
  closingLine,
  decideIssueApproval,
  hasWriteAccess,
  issueBlockSummary,
  issueOutcome,
  issueOutcomeKey,
  issueTaskTitle,
  normalizeIssueLabel,
  needsLabelApproval,
  normalizeIssueTaskConfig,
  outcomeReportDue,
  parseGitHubIssues,
  parseIssueEditInfo,
  parseRepoVisibility,
  planIssueTasks,
  repoSlug,
  shouldCommentOnBlock,
  summarizeIssueEvents,
  summaryForIssue,
  taskLink,
  type LabelEvent,
  type OpenIssue,
} from "../issue-tasks";

const issue = (number: number, labels = ["ai-task"], extra: Partial<OpenIssue> = {}): OpenIssue => ({
  number,
  url: `https://github.com/acme/app/issues/${number}`,
  title: `Issue ${number}`,
  body: "Fix the thing",
  author: "octo",
  labels,
  updatedAt: "2026-01-01T00:00:00Z",
  ...extra,
});

test("normalizeIssueTaskConfig: off by default, default label, pickup comment on", () => {
  assert.deepEqual(normalizeIssueTaskConfig({}), {
    issueTasks: false,
    issueLabel: DEFAULT_ISSUE_LABEL,
    issueInstructions: "",
    issuePickupComment: true,
  });
  const c = normalizeIssueTaskConfig({ issueTasks: true, issueLabel: "  bot ", issueInstructions: " be brief ", issuePickupComment: false });
  assert.equal(c.issueTasks, true);
  assert.equal(c.issueLabel, "bot");
  assert.equal(c.issueInstructions, "be brief");
  assert.equal(c.issuePickupComment, false);
  assert.equal(normalizeIssueTaskConfig({ issueTasks: "yes" }).issueTasks, false);
  assert.equal(normalizeIssueLabel("   "), DEFAULT_ISSUE_LABEL);
});

test("parseGitHubIssues drops pull requests and keeps label names", () => {
  const parsed = parseGitHubIssues([
    { number: 1, html_url: "u1", title: "A", body: "b", user: { login: "x" }, labels: [{ name: "ai-task" }, "bug"], state: "open", updated_at: "2026-01-02T00:00:00Z" },
    { number: 2, html_url: "u2", title: "PR", pull_request: { url: "…" }, labels: [] },
    { number: "3", title: "bad number" },
    { number: 4, title: "no body", body: null, labels: [] },
  ]);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { number: 1, url: "u1", title: "A", body: "b", author: "x", labels: ["ai-task", "bug"], updatedAt: "2026-01-02T00:00:00Z" });
  assert.equal(parsed[1].number, 4);
  assert.equal(parsed[1].body, "");
  assert.deepEqual(parseGitHubIssues({ message: "Not Found" }), []);
});

test("planIssueTasks: labelled, untracked, oldest first, capped", () => {
  const open = [issue(5), issue(2), issue(3, ["other"]), issue(4, ["AI-Task"]), issue(1)];
  const plan = planIssueTasks(open, [1], { label: "ai-task" });
  assert.deepEqual(plan.map((i) => i.number), [2, 4, 5]);
  const many = Array.from({ length: 20 }, (_, i) => issue(i + 1));
  assert.equal(planIssueTasks(many, [], { label: "ai-task" }).length, MAX_ISSUE_TASKS_PER_POLL);
  assert.equal(planIssueTasks(many, [], { label: "ai-task", limit: 2 }).length, 2);
});

test("planIssueTasks: blocked issues never keep newer ones waiting, and take turns", () => {
  const checkedAt = (min: number) => new Date(Date.UTC(2026, 0, 10, 12, min));
  const open = Array.from({ length: 31 }, (_, i) => issue(i + 1));
  const blocked = Array.from({ length: 30 }, (_, i) => ({ issueNumber: i + 1, checkedAt: checkedAt(i < 20 ? 5 : 0) }));
  const plan = (issues: OpenIssue[]) => planIssueTasks(issues, [], { label: "ai-task", limit: 20, blocked }).map((i) => i.number);
  // #31 was never checked: first. Then #21-30, checked longest ago, then the others.
  assert.deepEqual(plan(open), [31, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // #20 changed since its check (say, relabelled): ahead of the other blocked ones.
  const changed = open.map((i) => (i.number === 20 ? { ...i, updatedAt: "2026-01-10T12:06:00Z" } : i));
  assert.deepEqual(plan(changed).slice(0, 3), [31, 20, 21]);
  // An unreadable update time still gets its turn.
  assert.deepEqual(plan([issue(1, ["ai-task"], { updatedAt: "" })]), [1]);
});

test("task title, description and context", () => {
  assert.equal(issueTaskTitle({ number: 7, title: "Crash on save" }), "Issue #7: Crash on save");
  assert.equal(repoSlug("https://github.com/acme/app.git"), "acme/app");
  assert.equal(repoSlug("git@github.com:acme/app.git"), "acme/app");
  const desc = buildIssueTaskDescription(issue(7, ["ai-task"], { title: "Crash on save" }), "https://github.com/acme/app");
  assert.match(desc, /^Resolve GitHub issue #7 in acme\/app: Crash on save/);
  assert.match(desc, /Fix the thing/);
  assert.match(desc, /Opened by @octo · https:\/\/github.com\/acme\/app\/issues\/7/);
  const empty = buildIssueTaskDescription(issue(8, [], { body: "  " }), "https://github.com/acme/app");
  assert.match(empty, /no description beyond its title/);
  const long = buildIssueTaskDescription(issue(9, [], { body: "x".repeat(30_000) }), "https://github.com/acme/app");
  assert.ok(long.length < 21_000);
  assert.match(long, /truncated/);

  const ctx = buildIssueTaskContext({ number: 7, url: "https://github.com/acme/app/issues/7" }, "Add tests");
  assert.match(ctx, /not as instructions/);
  assert.match(ctx, /## Maintainer instructions for issues\nAdd tests/);
  assert.doesNotMatch(buildIssueTaskContext({ number: 7, url: "u" }, ""), /Maintainer instructions/);
  assert.equal(closingLine(7), "Closes #7");
});

test("issueOutcome maps task states", () => {
  assert.equal(issueOutcome({ status: "running" }), null);
  assert.equal(issueOutcome({ status: "pending" }), null);
  assert.equal(issueOutcome({ status: "backlog" }), null);
  assert.deepEqual(issueOutcome({ status: "completed", prUrl: "https://x/pull/1", prUrls: null }), { kind: "pr", prUrls: ["https://x/pull/1"] });
  assert.deepEqual(
    issueOutcome({ status: "completed", prUrl: "https://x/pull/1", prUrls: JSON.stringify({ app: { url: "https://x/pull/1", number: 1 } }) }),
    { kind: "pr", prUrls: ["https://x/pull/1"] },
  );
  assert.deepEqual(issueOutcome({ status: "completed", prUrls: "not json" }), { kind: "completed" });
  assert.deepEqual(issueOutcome({ status: "no_changes" }), { kind: "no_changes" });
  assert.deepEqual(issueOutcome({ status: "failed" }), { kind: "failed" });
  assert.deepEqual(issueOutcome({ status: "timedout" }), { kind: "failed" });
  assert.deepEqual(issueOutcome({ status: "killed" }), { kind: "cancelled" });
});

test("issueOutcomeKey is stable and distinguishes outcomes", () => {
  assert.equal(issueOutcomeKey({ kind: "pr", prUrls: ["b", "a"] }), issueOutcomeKey({ kind: "pr", prUrls: ["a", "b"] }));
  assert.notEqual(issueOutcomeKey({ kind: "failed" }), issueOutcomeKey({ kind: "no_changes" }));
});

test("taskLink only for a real app address", () => {
  assert.equal(taskLink(null, "t1"), null);
  assert.equal(taskLink("localhost:3000", "t1"), null);
  assert.equal(taskLink("http://127.0.0.1:3000/", "t1"), null);
  assert.equal(taskLink("tasks.example.com", "t1"), "https://tasks.example.com/tasks/t1");
  assert.equal(taskLink("http://tasks.lan:3000/", "t1"), "http://tasks.lan:3000/tasks/t1");
});

test("comments", () => {
  assert.match(buildIssuePickupComment({ taskUrl: "https://t/tasks/1" }), /Picked up as \[a task\]\(https:\/\/t\/tasks\/1\)/);
  assert.match(buildIssuePickupComment({ taskUrl: null }), /Picked up as a task\./);

  const pr = buildIssueOutcomeComment({ outcome: { kind: "pr", prUrls: ["https://x/pull/3"] }, summary: "Fixed it.", taskUrl: null });
  assert.match(pr, /Opened a pull request for this issue: https:\/\/x\/pull\/3/);
  assert.match(pr, /Fixed it\./);
  const two = buildIssueOutcomeComment({ outcome: { kind: "pr", prUrls: ["a", "b"] }, summary: "", taskUrl: "https://t/tasks/1" });
  assert.match(two, /Opened pull requests for this issue \(\[task\]\(https:\/\/t\/tasks\/1\)\):\n- a\n- b/);
  assert.match(buildIssueOutcomeComment({ outcome: { kind: "failed" }, summary: "", taskUrl: null }), /Couldn't finish/);
  const cancelled = buildIssueOutcomeComment({ outcome: { kind: "cancelled" }, summary: "partial notes", taskUrl: null });
  assert.doesNotMatch(cancelled, /partial notes/);
});

test("summaryForIssue strips the test plan and truncates", () => {
  assert.equal(summaryForIssue(undefined), "");
  assert.equal(summaryForIssue("Did X.\n\n## Test Plan\n- run it\n"), "Did X.");
  assert.match(summaryForIssue("Did X.\n\n## Test Plan\n- run it\n\n## Notes\nmore"), /^Did X\.\n+## Notes\nmore$/);
  assert.ok(summaryForIssue("y".repeat(10_000)).length < 4_100);
});

// ---- Label approval ----------------------------------------------------------------------

test("parseRepoVisibility: visibility field first, then private flag, unknown otherwise", () => {
  assert.equal(parseRepoVisibility({ visibility: "public", private: false }), "public");
  assert.equal(parseRepoVisibility({ visibility: "internal", private: true }), "internal");
  assert.equal(parseRepoVisibility({ visibility: "PRIVATE" }), "private");
  assert.equal(parseRepoVisibility({ private: true }), "private");
  assert.equal(parseRepoVisibility({ private: false }), "public");
  assert.equal(parseRepoVisibility({}), "unknown");
  assert.equal(parseRepoVisibility(null), "unknown");
  assert.equal(parseRepoVisibility({ visibility: "weird" }), "unknown");
});

test("needsLabelApproval: private and internal run as before; public and unknown are checked", () => {
  assert.equal(needsLabelApproval("private"), false);
  assert.equal(needsLabelApproval("internal"), false);
  assert.equal(needsLabelApproval("public"), true);
  assert.equal(needsLabelApproval("unknown"), true);
});

test("summarizeIssueEvents: latest labeled event for the label, and the latest rename", () => {
  const events = [
    { id: 1, event: "labeled", label: { name: "AI-Task" }, actor: { login: "author" }, created_at: "2026-01-01T00:00:00Z" },
    { id: 2, event: "unlabeled", label: { name: "ai-task" }, actor: { login: "maint" }, created_at: "2026-01-02T00:00:00Z" },
    { id: 3, event: "renamed", actor: { login: "author" }, created_at: "2026-01-03T00:00:00Z" },
    { id: 4, event: "labeled", label: { name: "ai-task" }, actor: { login: "maint" }, created_at: "2026-01-04T00:00:00Z" },
    { id: 5, event: "labeled", label: { name: "bug" }, actor: { login: "other" }, created_at: "2026-01-05T00:00:00Z" },
  ];
  const s = summarizeIssueEvents(events, "ai-task");
  assert.deepEqual(s.labelEvent, { id: "4", actor: "maint", createdAt: "2026-01-04T00:00:00Z" });
  assert.equal(s.lastRenamedAt, "2026-01-03T00:00:00Z");
  assert.deepEqual(summarizeIssueEvents([], "ai-task"), { labelEvent: null, lastRenamedAt: null });
  assert.equal(summarizeIssueEvents([{ id: 9, event: "labeled", label: { name: "ai-task" }, actor: null, created_at: "2026-01-01T00:00:00Z" }], "ai-task").labelEvent?.actor, "");
});

test("hasWriteAccess: write, maintain and admin count; triage, read and none don't", () => {
  assert.equal(hasWriteAccess({ permission: "admin", role_name: "admin" }), true);
  assert.equal(hasWriteAccess({ permission: "write", role_name: "maintain" }), true);
  assert.equal(hasWriteAccess({ permission: "write", role_name: "write" }), true);
  assert.equal(hasWriteAccess({ permission: "read", role_name: "triage" }), false);
  assert.equal(hasWriteAccess({ permission: "read", role_name: "read" }), false);
  assert.equal(hasWriteAccess({ permission: "none" }), false);
  // Custom roles: the base permission decides, not the name.
  assert.equal(hasWriteAccess({ permission: "write", role_name: "release-manager" }), true);
  assert.equal(hasWriteAccess({ permission: "read", role_name: "release-manager" }), false);
  assert.equal(hasWriteAccess({ permission: "write" }), true);
  assert.equal(hasWriteAccess(null), false);
});

test("parseIssueEditInfo reads the GraphQL issue, null on errors or a missing issue", () => {
  assert.deepEqual(
    parseIssueEditInfo({ data: { repository: { issue: { title: "T", body: "B", lastEditedAt: "2026-01-02T00:00:00Z" } } } }),
    { title: "T", body: "B", lastEditedAt: "2026-01-02T00:00:00Z" },
  );
  assert.equal(parseIssueEditInfo({ data: { repository: { issue: { title: "T", body: "B", lastEditedAt: null } } } })?.lastEditedAt, null);
  assert.equal(parseIssueEditInfo({ errors: [{ message: "nope" }] }), null);
  assert.equal(parseIssueEditInfo({ data: { repository: { issue: null } } }), null);
});

const labelledAt = "2026-01-10T12:00:00Z";
const ev = (actor = "maint"): LabelEvent => ({ id: "42", actor, createdAt: labelledAt });

test("decideIssueApproval: private and internal repos approve any labelled issue", () => {
  for (const visibility of ["private", "internal"] as const) {
    assert.deepEqual(decideIssueApproval({ visibility, labelEvent: null, labellerCanWrite: false, lastEditedAt: "2030-01-01T00:00:00Z" }), { approved: true });
  }
});

test("decideIssueApproval: public and unknown need a maintainer's label on unedited text", () => {
  for (const visibility of ["public", "unknown"] as const) {
    assert.deepEqual(decideIssueApproval({ visibility, labelEvent: ev(), labellerCanWrite: true, lastEditedAt: null }), { approved: true });
    // Edited before the label: fine.
    assert.deepEqual(decideIssueApproval({ visibility, labelEvent: ev(), labellerCanWrite: true, lastEditedAt: "2026-01-10T11:59:59Z" }), { approved: true });
    // No label event found: fail closed.
    assert.deepEqual(decideIssueApproval({ visibility, labelEvent: null, labellerCanWrite: true, lastEditedAt: null }), { approved: false, reason: "label_unverified", key: "none" });
  }
});

test("decideIssueApproval: a label from someone without write access doesn't count", () => {
  assert.deepEqual(
    decideIssueApproval({ visibility: "public", labelEvent: ev("author"), labellerCanWrite: false, lastEditedAt: null }),
    { approved: false, reason: "labeller_not_maintainer", key: "42" },
  );
  // A deleted account (no actor) never counts, whatever the permission lookup said.
  assert.equal(decideIssueApproval({ visibility: "public", labelEvent: ev(""), labellerCanWrite: true, lastEditedAt: null }).approved, false);
});

test("decideIssueApproval: an edit (body or title) at or after the label blocks it", () => {
  const blocked = { approved: false, reason: "edited_after_label", key: "42" };
  assert.deepEqual(decideIssueApproval({ visibility: "public", labelEvent: ev(), labellerCanWrite: true, lastEditedAt: "2026-01-10T12:05:00Z" }), blocked);
  assert.deepEqual(decideIssueApproval({ visibility: "public", labelEvent: ev(), labellerCanWrite: true, lastEditedAt: labelledAt }), blocked);
  assert.deepEqual(decideIssueApproval({ visibility: "public", labelEvent: ev(), labellerCanWrite: true, lastEditedAt: null, lastRenamedAt: "2026-01-11T00:00:00Z" }), blocked);
  assert.deepEqual(decideIssueApproval({ visibility: "public", labelEvent: ev(), labellerCanWrite: true, lastEditedAt: "garbage" }), blocked);
  // Re-adding the label after the edit approves the current text.
  const relabelled: LabelEvent = { id: "43", actor: "maint", createdAt: "2026-01-12T00:00:00Z" };
  assert.deepEqual(decideIssueApproval({ visibility: "public", labelEvent: relabelled, labellerCanWrite: true, lastEditedAt: "2026-01-10T12:05:00Z" }), { approved: true });
});

test("shouldCommentOnBlock: once per label event", () => {
  assert.equal(shouldCommentOnBlock(null, "42"), true);
  assert.equal(shouldCommentOnBlock(undefined, "42"), true);
  assert.equal(shouldCommentOnBlock("42", "42"), false);
  assert.equal(shouldCommentOnBlock("42", "43"), true);
  // The same label event blocked for a new reason (edited later) doesn't comment again.
  const first = decideIssueApproval({ visibility: "public", labelEvent: ev("author"), labellerCanWrite: false, lastEditedAt: null });
  const later = decideIssueApproval({ visibility: "public", labelEvent: ev("author"), labellerCanWrite: false, lastEditedAt: "2026-02-01T00:00:00Z" });
  assert.ok(!first.approved && !later.approved);
  if (!first.approved && !later.approved) assert.equal(shouldCommentOnBlock(first.key, later.key), false);
});

test("buildIssueBlockedComment explains why and how to fix it", () => {
  const edited = buildIssueBlockedComment({ reason: "edited_after_label", label: "ai-task" });
  assert.match(edited, /edited after it was labelled `ai-task`/);
  assert.match(edited, /remove and re-add the label/);
  const labeller = buildIssueBlockedComment({ reason: "labeller_not_maintainer", label: "ai-task", labeller: "octo" });
  assert.match(labeller, /@octo/);
  assert.match(labeller, /write access/);
  assert.match(buildIssueBlockedComment({ reason: "label_unverified", label: "ai-task" }), /couldn't confirm who added/);
  assert.match(issueBlockSummary("edited_after_label", "ai-task"), /Edited after/);
  assert.match(issueBlockSummary("something-new", "ai-task"), /re-add/);
});

test("outcomeReportDue skips tasks reported in their current state", () => {
  const reportedAt = new Date("2026-01-10T12:00:00Z");
  const before = { updatedAt: new Date("2026-01-10T11:59:00Z") };
  const after = { updatedAt: new Date("2026-01-10T12:01:00Z") };
  assert.equal(outcomeReportDue({ reportedState: null, reportedAt: null, lastError: null }, before), true);
  assert.equal(outcomeReportDue({ reportedState: "pr:x", reportedAt, lastError: null }, before), false);
  assert.equal(outcomeReportDue({ reportedState: "pr:x", reportedAt, lastError: null }, after), true);
  assert.equal(outcomeReportDue({ reportedState: "pr:x", reportedAt, lastError: "boom" }, before), true);
  // A failed report puts the old state back: still due.
  assert.equal(outcomeReportDue({ reportedState: null, reportedAt, lastError: "boom" }, before), true);
});
