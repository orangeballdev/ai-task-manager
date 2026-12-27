// The Inbox's task bits (src/app/inbox/InboxTaskResult.tsx) rendered to HTML with
// react-dom/server: the "View task" button (only on items about a task, linking to the task page)
// and the task result panel (markdown, collapsed with "Show more" / "Show full result" when long,
// "No result yet" in the detail pane, nothing for items with no task). The rules behind them
// (taskResult, resultIsLong, withTaskResults) are in inbox.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskResultPanel, ViewTaskButton } from "@/app/inbox/InboxTaskResult";
import { itemsForTask, proposalItem, taskResult, type InboxItem, type InboxTaskRow } from "@/lib/inbox";

const row: InboxTaskRow = {
  id: "t1", title: "Document billing", workload: "coding", status: "completed", reviewStatus: "in_review",
  prSummary: "## Summary\n\nAdded docs.", prUrl: null, teamProgress: null, toolRequest: null, agentId: null,
  updatedAt: new Date("2026-12-21T09:00:00Z"), repos: [{ alias: "api" }],
};
const review = (over: Partial<InboxItem> = {}): InboxItem => ({ ...itemsForTask(row, null)[0], ...over });
const proposal = proposalItem({ id: "p1", title: "Docs", description: "Write docs", rationale: "None yet", size: "S", category: "docs", repoAlias: "api", repoUrl: "", agentId: null, createdAt: new Date() }, null);

test("View task links to the task page, only for items about a task", () => {
  const html = renderToStaticMarkup(<ViewTaskButton item={review()} />);
  assert.match(html, /href="\/tasks\/t1"/);
  assert.match(html, />View task</);
  assert.match(html, /data-testid="inbox-view-task"/);
  // A link, not a button: it can't be mistaken for (or submit) an Approve / Reject action.
  assert.doesNotMatch(html, /<button/);
  assert.equal(renderToStaticMarkup(<ViewTaskButton item={proposal} />), "");
});

test("a short result renders as markdown, expanded, without a toggle", () => {
  const html = renderToStaticMarkup(<TaskResultPanel item={review({ result: taskResult({ agentResult: "Added **4** endpoints." }) })} />);
  assert.match(html, /Task result/);
  assert.match(html, /<strong[^>]*>4<\/strong>/);
  assert.match(html, /data-collapsed="false"/);
  assert.doesNotMatch(html, /inbox-result-toggle/);
});

test("a long result starts collapsed with Show more; a clipped preview offers the full result", () => {
  const long = Array.from({ length: 20 }, (_, i) => `- point ${i}`).join("\n");
  const html = renderToStaticMarkup(<TaskResultPanel item={review({ result: taskResult({ agentResult: long }) })} />);
  assert.match(html, /data-collapsed="true"/);
  assert.match(html, />Show more</);
  assert.match(html, /aria-expanded="false"/);
  const clipped = renderToStaticMarkup(<TaskResultPanel item={review({ result: taskResult({ agentResult: "word ".repeat(1000) }, 1500) })} />);
  assert.match(clipped, />Show full result</);
  const changes = renderToStaticMarkup(<TaskResultPanel item={review({ result: taskResult({ changesSummary: "# PR: x" }) })} />);
  assert.match(changes, /Changes summary/);
});

test("no result yet: a placeholder in the detail pane, nothing in the list; nothing for items with no task", () => {
  assert.match(renderToStaticMarkup(<TaskResultPanel item={review({ result: null })} placeholder />), /No result yet/);
  assert.equal(renderToStaticMarkup(<TaskResultPanel item={review({ result: null })} />), "");
  assert.equal(renderToStaticMarkup(<TaskResultPanel item={review()} placeholder />), "", "not loaded → nothing");
  assert.equal(renderToStaticMarkup(<TaskResultPanel item={{ ...proposal, result: null }} placeholder />), "");
});

test("the Inbox shows both on list cards and in the detail pane", () => {
  const src = readFileSync(path.resolve(__dirname, "../../app/inbox/InboxClient.tsx"), "utf8");
  assert.equal(src.split("<ViewTaskButton").length - 1, 2);
  assert.equal(src.split("<TaskResultPanel").length - 1, 2);
});

test("a proposal offers Request changes next to approving and dismissing, and a revised one shows its diff", async () => {
  const { InboxCard } = await import("@/app/inbox/InboxClient");
  const revised = proposalItem(
    { id: "p2", title: "Docs", description: "Write short docs", rationale: "None yet", size: "s", category: "docs", repoAlias: "api", repoUrl: "", agentId: null, createdAt: new Date() }, null,
    { feedback: "Shorter", note: "Made it shorter.", error: null, finishedAt: new Date(), diff: [{ op: "-", text: "Write docs" }, { op: "+", text: "Write short docs" }] },
  );
  const html = renderToStaticMarkup(<InboxCard item={revised} pending={undefined} onAct={() => true} onUndo={() => {}} onToggleRead={() => {}} selected={false} now={new Date()} cardRef={() => {}} onSelect={() => {}} />);
  for (const s of ["Approve &amp; start", "Request changes…", "Dismiss with a reason…", "Revised · api", "Made it shorter.", "Write short docs"]) assert.ok(html.includes(s), s);
});

test("a task waiting for approval shows its branches on the card and in the detail pane", async () => {
  const { InboxCard } = await import("@/app/inbox/InboxClient");
  const { BranchRows } = await import("@/app/inbox/InboxBranches");
  const text = (html: string) => html.replace(/<[^>]+>/g, "");
  const card = (item: InboxItem) => renderToStaticMarkup(<InboxCard item={item} pending={undefined} onAct={() => true} onUndo={() => {}} onToggleRead={() => {}} selected={false} now={new Date()} cardRef={() => {}} onSelect={() => {}} />);
  const item: InboxItem = {
    ...proposal,
    branches: {
      repos: [{ url: "https://github.com/acme/api.git", alias: "api", baseBranch: "api-agent", baseBranchSource: "agent", startsFrom: "api-agent" }],
      destination: { afterCompletion: "target", targetBranch: "api-agent", label: "Push to api-agent", source: "agent" },
    },
  };
  assert.ok(text(card(item)).includes("Starts from api-agent (agent setting) · When finished: Push to api-agent (agent setting)"));
  assert.ok(text(renderToStaticMarkup(<dl><BranchRows item={item} /></dl>)).includes("Starts fromapi-agent (agent setting)When finishedPush to api-agent (agent setting)"));
  assert.doesNotMatch(card(proposal), /inbox-branches/);
});

test("the agent form offers branch fields per repository, each unset one naming its default", async () => {
  const { RepoBranchFields } = await import("@/app/agents/RepoBranchFields");
  const url = "https://github.com/acme/api.git";
  const options = { catalog: [{ url, alias: "api" }], saved: [{ url, alias: "api", saved: true, defaultBranch: "develop", defaultGitMode: "target", defaultTargetBranch: "develop" }], defaultBranch: "main" } as never;
  const html = (text: string) => renderToStaticMarkup(<RepoBranchFields text={text} drafts={{}} onChange={() => {}} options={options} />);
  for (const s of ["Base branch", "Repository default: develop", "Repository default: push to develop", "Its tasks start from develop"]) assert.ok(html("api").includes(s), s);
  assert.match(html(""), /each repository(&#x27;|')s own branch defaults/);
});
