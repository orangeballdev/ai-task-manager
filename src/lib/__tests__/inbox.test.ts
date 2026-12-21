// The Inbox's pure rules: items from task / proposal rows, ids, filters, counts, day groups,
// decisions, the list ⇄ split preference and keyboard selection.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  INBOX_SPLIT_MIN_WIDTH,
  INBOX_VIEW_KEY,
  actionFor,
  dayGroup,
  effectiveInboxView,
  feedbackProblem,
  filterInbox,
  firstParagraph,
  groupByDay,
  inboxCounts,
  inboxKeyAction,
  inboxSources,
  inboxSummary,
  itemsForTask,
  memoryNoteItem,
  voiceRuleItem,
  moveInboxSelection,
  openItemsByAgent,
  parseInboxId,
  proposalItem,
  readInboxView,
  ruleApprovalItem,
  reconcileSelection,
  sortInbox,
  writeInboxView,
  type InboxAgentRef,
  type InboxTaskRow,
} from "../inbox";

const NOW = new Date("2026-12-21T15:00:00");
const AGENT: InboxAgentRef = { id: "ag1", name: "Docs bot", href: "/agents/ag1", initials: "DB", avatarBg: "#fff", avatarFg: "#000" };

function task(p: Partial<InboxTaskRow> = {}): InboxTaskRow {
  return {
    id: "t1", title: "Document billing", workload: "coding", status: "completed", reviewStatus: "in_review",
    prSummary: "## Summary\n\nAdded docs for 4 endpoints.\n\n- GET /invoices", prUrl: "https://github.com/a/b/pull/1",
    teamProgress: null, toolRequest: null, agentId: null, updatedAt: new Date("2026-12-21T09:00:00"), repos: [{ alias: "api" }], ...p,
  };
}

const progress = JSON.stringify({
  teamId: "tm", teamName: "Ship it", startedAt: "2026-12-21T08:00:00Z", finishedAt: null,
  stages: [
    { memberId: "m1", name: "Planner", status: "awaiting_approval", startedAt: null, finishedAt: "2026-12-21T10:00:00Z", note: null, requiresApproval: true, output: "Plan: three steps.\n\nDetails…" },
    { memberId: "m2", name: "Implementer", status: "pending", startedAt: null, finishedAt: null, note: null },
    { memberId: "m3", name: "Reviewer", status: "pending", startedAt: null, finishedAt: null, note: null },
  ],
});

const toolRequest = (status: string) => JSON.stringify({
  items: [{ kind: "pip", spec: "whisperx==3.3.1", name: "whisperx", reason: "Needed for timestamps." }],
  status, requestedAt: "2026-12-21T11:00:00Z",
});

describe("items from rows", () => {
  it("an approval-rule request becomes an approval saying what will happen and why, reject needing a reason", () => {
    const it = ruleApprovalItem(
      { id: "rq1", action: "external_message", actionLabel: "Send an external message", phase: "during_run", title: "Send email to bob@x.com: “Refund”", details: "To: bob@x.com\n\nHi Bob", reason: "Global rule: sending an external message needs approval", onReject: "Nothing is sent.", requestedAt: new Date("2026-12-21T12:00:00Z") },
      task({ status: "awaiting_approval", reviewStatus: null }),
      AGENT,
    );
    assert.equal(it.id, "rule_approval:rq1");
    assert.equal(it.type, "approval");
    assert.equal(it.tag, "Rule · Send an external message");
    assert.match(it.summary, /^Why: Global rule/);
    assert.ok(it.body?.includes("Hi Bob") && it.body.includes("If you reject: Nothing is sent."));
    assert.equal(it.href, "/tasks/t1#approvals");
    assert.deepEqual([it.actions.primary.label, it.actions.secondary.label, it.actions.secondary.feedback], ["Approve", "Reject", "required"]);
    assert.equal(parseInboxId(it.id)?.kind, "rule_approval");
  });

  it("a finished task In Review becomes a review item with Mark done / Request changes / Reply", () => {
    const [it] = itemsForTask(task(), AGENT);
    assert.equal(it.id, "review:t1");
    assert.equal(it.type, "review");
    assert.equal(it.summary, "Added docs for 4 endpoints.");
    assert.ok(it.body?.includes("GET /invoices"));
    assert.deepEqual([it.actions.primary.label, it.actions.secondary.label, it.actions.secondary.feedback, it.actions.reply?.decision], ["Mark done", "Request changes", "required", "reply"]);
    assert.equal(it.agent?.name, "Docs bot");
    assert.equal(it.task?.context, "api");
    assert.deepEqual(it.preview, { kind: "links", items: [{ label: "Pull request", href: "https://github.com/a/b/pull/1" }] });
  });

  it("a team stage gate becomes an approval naming the next stage, with its steps and full output", () => {
    const [it] = itemsForTask(task({ status: "awaiting_approval", reviewStatus: null, teamProgress: progress }), null);
    assert.equal(it.id, "team_stage:t1");
    assert.equal(it.title, "Planner stage finished: approve to start Implementer");
    assert.equal(it.createdAt, "2026-12-21T10:00:00.000Z");
    assert.deepEqual(it.preview, { kind: "steps", steps: [{ name: "Planner", state: "done" }, { name: "Implementer", state: "current" }, { name: "Reviewer", state: "todo" }] });
    assert.ok(it.body?.includes("Details…"));
    assert.equal(it.actions.secondary.label, "Request changes");
  });

  it("a tool request becomes an approval; a failed one offers Retry; one downloading needs nothing", () => {
    const [it] = itemsForTask(task({ status: "awaiting_approval", toolRequest: toolRequest("pending") }), AGENT);
    assert.equal(it.kind, "tool_request");
    assert.match(it.title, /^Install whisperx==3\.3\.1/);
    assert.equal(it.actions.secondary.label, "Decline");
    const [failed] = itemsForTask(task({ status: "awaiting_approval", toolRequest: toolRequest("failed") }), AGENT);
    assert.deepEqual([failed.actions.primary.label, failed.tone], ["Retry", "bad"]);
    assert.deepEqual(itemsForTask(task({ status: "awaiting_approval", toolRequest: toolRequest("installing") }), AGENT), []);
  });

  it("an agent proposal becomes a proposal item with Accept / Dismiss and no reply", () => {
    const it = proposalItem({ id: "p1", title: "Add tests", description: "Write tests for X.", rationale: "X is untested.", size: "s", category: "tests", repoAlias: "api", repoUrl: "u", agentId: "ag1", createdAt: NOW }, AGENT);
    assert.deepEqual([it.id, it.type, it.summary, it.actions.primary.label, it.actions.secondary.label, it.actions.reply], ["proposal:p1", "proposal", "X is untested.", "Accept", "Dismiss", null]);
    assert.equal(it.href, "/agents/ag1");
  });

  it("firstParagraph skips headings and flattens markdown", () => {
    assert.equal(firstParagraph("# Title\n\n**Bold** and `code`\nnext line"), "Bold and code next line");
    assert.equal(firstParagraph(null), "");
  });
});

describe("memory note items", () => {
  const row = { id: "mn1", agentId: "ag1", text: "Staging deploys need the VPN.", reason: "Two runs timed out.", createdAt: new Date("2026-12-21T12:00:00"), usedTokens: 1900, capTokens: 2000 };
  it("a proposed note is an approval: Remember / Discard, no reply, linking to the Memory tab", () => {
    const it = memoryNoteItem(row, AGENT, 8);
    assert.equal(it.id, "memory_note:mn1");
    assert.equal(it.type, "approval");
    assert.equal(it.href, "/agents/ag1#memory");
    assert.equal(it.actions.primary.label, "Remember");
    assert.equal(it.actions.secondary.label, "Discard");
    assert.equal(it.actions.reply, null);
    assert.match(it.title, /Staging deploys need the VPN/);
    assert.match(it.summary, /1,908 \/ 2,000 tokens/);
    assert.equal(it.tone, "needs");
    assert.deepEqual(parseInboxId(it.id), { kind: "memory_note", ref: "mn1" });
  });
  it("flags a note that wouldn't fit under the cap", () => {
    const it = memoryNoteItem(row, AGENT, 200);
    assert.equal(it.tone, "bad");
    assert.match(it.summary, /Over the cap/);
  });
});

describe("ids, filters and counts", () => {
  const review = itemsForTask(task(), AGENT)[0];
  const stage = itemsForTask(task({ id: "t2", status: "awaiting_approval", teamProgress: progress }), null)[0];
  const items = sortInbox([review, stage]);

  it("parses ids and rejects unknown kinds", () => {
    assert.deepEqual(parseInboxId("review:t1"), { kind: "review", ref: "t1" });
    assert.equal(parseInboxId("nope:t1"), null);
    assert.equal(parseInboxId("review:"), null);
    assert.equal(parseInboxId(42), null);
  });

  it("sorts newest first and filters by type and source", () => {
    assert.deepEqual(items.map((i) => i.id), ["team_stage:t2", "review:t1"]);
    assert.deepEqual(filterInbox(items, { type: "review" }).map((i) => i.id), ["review:t1"]);
    assert.deepEqual(filterInbox(items, { source: "ag1" }).map((i) => i.id), ["review:t1"]);
    assert.deepEqual(filterInbox(items, { source: "tasks" }).map((i) => i.id), ["team_stage:t2"]);
    assert.equal(filterInbox(items, { type: "all", source: "all" }).length, 2);
  });

  it("counts by type and by source, agents first, and per agent", () => {
    assert.deepEqual(inboxCounts(items), { all: 2, approval: 1, proposal: 0, review: 1, question: 0 });
    assert.deepEqual(inboxSources(items).map((s) => [s.key, s.count]), [["ag1", 1], ["tasks", 1]]);
    assert.equal(openItemsByAgent(items).get("ag1"), 1);
    assert.equal(inboxSummary(inboxCounts(items)), "2 need you · 1 to approve · 1 to review");
    assert.equal(inboxSummary(inboxCounts([])), "Nothing needs you right now.");
  });

  it("groups by day", () => {
    assert.equal(dayGroup("2026-12-21T01:00:00", NOW), "Today");
    assert.equal(dayGroup("2026-12-20T23:00:00", NOW), "Yesterday");
    assert.equal(dayGroup("2026-12-10T23:00:00", NOW), "Earlier");
    assert.deepEqual(groupByDay(items, NOW).map((g) => [g.label, g.items.length]), [["Today", 2]]);
  });

  it("maps decisions to actions and checks required feedback", () => {
    assert.equal(actionFor(review, "approve")?.label, "Mark done");
    assert.equal(feedbackProblem(review.actions.secondary, "  "), "Say what to change before “Request changes”.");
    assert.equal(feedbackProblem(review.actions.secondary, "fix it"), null);
    assert.equal(feedbackProblem(review.actions.primary, ""), null);
  });
});

describe("view preference and keyboard", () => {
  it("splits only at 1280px and up, unless the user chose the list", () => {
    assert.equal(effectiveInboxView(null, INBOX_SPLIT_MIN_WIDTH - 1), "list");
    assert.equal(effectiveInboxView("split", 1000), "list");
    assert.equal(effectiveInboxView(null, INBOX_SPLIT_MIN_WIDTH), "split");
    assert.equal(effectiveInboxView("list", 1600), "list");
  });

  it("remembers the toggle and survives blocked storage", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    assert.equal(readInboxView(storage), null);
    writeInboxView(storage, "list");
    assert.equal(store.get(INBOX_VIEW_KEY), "list");
    assert.equal(readInboxView(storage), "list");
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    assert.equal(readInboxView(broken), null);
    assert.doesNotThrow(() => writeInboxView(broken, "split"));
  });

  it("j/k/arrows move, Enter opens, nothing while typing or with a modifier", () => {
    assert.deepEqual(inboxKeyAction({ key: "j" }), { type: "move", delta: 1 });
    assert.deepEqual(inboxKeyAction({ key: "ArrowUp" }), { type: "move", delta: -1 });
    assert.deepEqual(inboxKeyAction({ key: "Enter" }), { type: "open" });
    assert.equal(inboxKeyAction({ key: "j", targetIsEditable: true }), null);
    assert.equal(inboxKeyAction({ key: "k", metaKey: true }), null);
    assert.equal(inboxKeyAction({ key: "x" }), null);
  });

  it("moves the selection without wrapping and keeps it valid as items change", () => {
    const ids = ["a", "b", "c"];
    assert.equal(moveInboxSelection(ids, null, 1), "a");
    assert.equal(moveInboxSelection(ids, null, -1), "c");
    assert.equal(moveInboxSelection(ids, "c", 1), "c");
    assert.equal(moveInboxSelection(ids, "b", -1), "a");
    assert.equal(moveInboxSelection([], "a", 1), null);
    assert.equal(reconcileSelection(ids, ["a", "c"], "b"), "c");
    assert.equal(reconcileSelection(ids, ["a", "b"], "c"), "b");
    assert.equal(reconcileSelection(ids, ["a"], null), "a");
    assert.equal(reconcileSelection(ids, [], "a"), null);
  });
});

describe("voiceRuleItem", () => {
  it("is an approval with an optional reword and a size check", () => {
    const base = { id: "vs1", origin: "edit", rule: "Shorter sentences", reason: "You cut every sentence in half.", taskId: "t1", taskTitle: "Reply to Sam", evidence: "- Long one.\n+ Short.", charsAfter: 1200, limit: 3000, createdAt: "2026-12-21T10:00:00.000Z" };
    const it1 = voiceRuleItem(base);
    assert.equal(it1.id, "voice_rule:vs1");
    assert.equal(it1.type, "approval");
    assert.equal(it1.tone, "needs");
    assert.equal(it1.actions.primary.feedback, "optional");
    assert.equal(it1.href, "/tasks/t1");
    assert.match(it1.body ?? "", /\+ Shorter sentences/);
    assert.deepEqual(parseInboxId(it1.id), { kind: "voice_rule", ref: "vs1" });
    const over = voiceRuleItem({ ...base, taskId: null, charsAfter: 3500 });
    assert.equal(over.tone, "bad");
    assert.equal(over.href, "/skills/voice");
  });
});
