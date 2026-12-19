import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ISSUE_LABEL,
  MAX_ISSUE_TASKS_PER_POLL,
  buildIssueOutcomeComment,
  buildIssuePickupComment,
  buildIssueTaskContext,
  buildIssueTaskDescription,
  closingLine,
  issueOutcome,
  issueOutcomeKey,
  issueTaskTitle,
  normalizeIssueLabel,
  normalizeIssueTaskConfig,
  parseGitHubIssues,
  planIssueTasks,
  repoSlug,
  summaryForIssue,
  taskLink,
  type OpenIssue,
} from "../issue-tasks";

const issue = (number: number, labels = ["ai-task"], extra: Partial<OpenIssue> = {}): OpenIssue => ({
  number,
  url: `https://github.com/acme/app/issues/${number}`,
  title: `Issue ${number}`,
  body: "Fix the thing",
  author: "octo",
  labels,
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
    { number: 1, html_url: "u1", title: "A", body: "b", user: { login: "x" }, labels: [{ name: "ai-task" }, "bug"], state: "open" },
    { number: 2, html_url: "u2", title: "PR", pull_request: { url: "…" }, labels: [] },
    { number: "3", title: "bad number" },
    { number: 4, title: "no body", body: null, labels: [] },
  ]);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { number: 1, url: "u1", title: "A", body: "b", author: "x", labels: ["ai-task", "bug"] });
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
