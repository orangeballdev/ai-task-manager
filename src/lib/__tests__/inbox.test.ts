// The Inbox's pure rules: items from task / proposal / chat-action rows, ids, filters (type,
// source, workload, repository, unread), URL filters, counts, read state, day groups, decisions,
// the list ⇄ split preference and keyboard selection.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  agentApprovals,
  agentInboxItems,
  agentUpdateItem,
  needsDecision,
  needsYouTotal,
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
  placeOf,
  proposalItem,
  waitingByAgent,
  readInboxView,
  ruleApprovalItem,
  reconcileSelection,
  sortInbox,
  writeInboxView,
  activeFilterChips,
  inboxFilterMenus,
  applyReadState,
  chatActionItem,
  chatActionTargets,
  hasActiveFilter,
  idsToMarkRead,
  inboxFilterQuery,
  inboxItemVersion,
  inboxRepos,
  inboxWorkloads,
  parseInboxFilters,
  showRepoFilter,
  singleWorkload,
  unreadCount,
  KIND_TYPE,
  READ_DWELL_MS,
  RESULT_PREVIEW_LIMIT,
  clipMarkdown,
  resultIsLong,
  resultLabel,
  taskResult,
  withTaskResults,
  type InboxAgentRef,
  type InboxChatActionRow,
  type InboxItem,
  type InboxTaskRow,
} from "../inbox";

const NOW = new Date("2026-12-21T15:00:00");
const AGENT: InboxAgentRef = { id: "ag1", name: "Docs bot", href: "/agents/ag1", initials: "DB", avatarBg: "#fff", avatarFg: "#000" };

function task(p: Partial<InboxTaskRow> = {}): InboxTaskRow {
  return {
    id: "t1", title: "Document billing", workload: "coding", status: "completed", reviewStatus: "in_review",
    prSummary: "## Summary\n\nAdded docs for 4 endpoints.\n\n- GET /invoices", prUrl: "https://github.com/a/b/pull/1",
    teamProgress: null, toolRequest: null, agentId: null, updatedAt: new Date("2026-12-21T09:00:00Z"), repos: [{ alias: "api" }], ...p,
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
    assert.ok(it.body?.includes("```\nTo: bob@x.com\n\nHi Bob\n```"), "shown verbatim");
    const fenced = ruleApprovalItem({ id: "rq2", action: "external_tool", actionLabel: "x", phase: "during_run", title: "t", details: "a\n````\nb", reason: "r", onReject: "n", requestedAt: new Date() }, null, null);
    assert.ok(fenced.body?.includes("`````\na\n````\nb\n`````"), "the fence is longer than any in the text");
    assert.equal(it.href, "/tasks/t1#approvals");
    assert.deepEqual([it.actions.primary?.label, it.actions.secondary.label, it.actions.secondary.feedback], ["Approve", "Reject", "required"]);
    assert.equal(parseInboxId(it.id)?.kind, "rule_approval");
  });

  it("an external tool's request is laid out as fields with what each decision does", () => {
    const it = ruleApprovalItem(
      { id: "rq3", action: "external_tool", actionLabel: "x", phase: "during_run", title: "Use create_task on tm", details: "raw", reason: "Global rule", onReject: "The call isn't made.", payload: { server: "tm", tool: "create_task", args: { title: "Re-check", autoStart: true } }, requestedAt: new Date() },
      task({ status: "awaiting_approval", reviewStatus: null }), AGENT,
    );
    assert.equal(it.title, "Create task on tm: “Re-check”");
    assert.match(it.summary, /asking your permission.*hasn't happened yet/);
    assert.deepEqual(it.call?.fields.map((f) => [f.label, f.value]), [["Title", "Re-check"], ["Auto start", "Yes"]]);
    assert.match(it.call?.approve ?? "", /once, with exactly the details below/);
    assert.equal(it.call?.reject, "The call isn't made.");
  });

  it("an agent's approvals are its approvals and proposals, not reviews or other sources", () => {
    const req = (id: string, agent: typeof AGENT | null) => ruleApprovalItem({ id, action: "public_post", actionLabel: "x", phase: "during_run", title: "t", details: null, reason: "r", onReject: "n", requestedAt: new Date() }, null, agent);
    const mine = req("a", AGENT);
    const other = req("b", { ...AGENT, id: "other" });
    const items = [mine, other, req("c", null), ...itemsForTask(task(), AGENT), { ...mine, id: "proposal:p", type: "proposal" as const }];
    assert.deepEqual(agentApprovals(items, AGENT.id).map((i) => i.id), [mine.id, "proposal:p"]);
  });

  it("an agent's proposals wait on its Approvals tab and its notes on its Memory tab; the rest is the Inbox", () => {
    const proposal = (agent: typeof AGENT | null) => proposalItem({ id: "p1", title: "Add tests", description: "d", rationale: "r", size: "s", category: "tests", repoAlias: "api", repoUrl: "u", agentId: agent?.id ?? null, createdAt: NOW }, agent);
    const note = memoryNoteItem({ id: "mn1", agentId: "ag1", text: "Use pnpm.", reason: null, createdAt: NOW, usedTokens: 0, capTokens: 2000 }, AGENT, 3);
    const rule = ruleApprovalItem({ id: "rq", action: "public_post", actionLabel: "x", phase: "during_run", title: "t", details: null, reason: "r", onReject: "n", requestedAt: NOW }, null, AGENT);
    const [stage] = itemsForTask(task({ id: "t2", status: "awaiting_approval", reviewStatus: null, teamProgress: progress }), AGENT);
    const flagged = { ...rule, id: "run_flag:f", kind: "run_flag" as const, type: "flagged" as const };
    const [review] = itemsForTask(task(), AGENT);

    assert.deepEqual([proposal(AGENT), note, rule, stage, flagged, review].map(placeOf), ["approvals", "memory", "inbox", "inbox", "inbox", "inbox"]);
    assert.equal(placeOf(proposal(null)), "inbox", "no agent, so no page to put it on");

    const items = [proposal(AGENT), note, rule, stage, flagged, review];
    assert.deepEqual(agentApprovals(items, AGENT.id).map((i) => i.kind), ["proposal", "rule_approval", "team_stage"], "a note isn't on the Approvals tab");
    const news = { ...flagged, id: "agent_update:c", kind: "agent_update" as const, type: "update" as const };
    assert.deepEqual(agentInboxItems([...items, news, { ...flagged, agent: { ...AGENT, id: "other" } }], AGENT.id).map((i) => i.id), ["run_flag:f", "agent_update:c"], "the Inbox tab has what isn't on another tab");
    // Each waiting item is counted once, where it's shown; finished work isn't waiting.
    assert.deepEqual(waitingByAgent(items).get(AGENT.id), { total: 5, approvals: 3, memoryNotes: 1, other: 1 });
    assert.equal(waitingByAgent([proposal(null), review]).size, 0);
  });

  it("a finished task In Review becomes a review item with Mark done / Request changes / Reply", () => {
    const [it] = itemsForTask(task(), AGENT);
    assert.equal(it.id, "review:t1");
    assert.equal(it.type, "review");
    assert.equal(it.summary, "Added docs for 4 endpoints.");
    assert.ok(it.body?.includes("GET /invoices"));
    assert.deepEqual([it.actions.primary?.label, it.actions.secondary.label, it.actions.secondary.feedback, it.actions.reply?.decision], ["Mark done", "Request changes", "required", "reply"]);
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
    assert.deepEqual([failed.actions.primary?.label, failed.tone], ["Retry", "bad"]);
    assert.deepEqual(itemsForTask(task({ status: "awaiting_approval", toolRequest: toolRequest("installing") }), AGENT), []);
  });

  it("an agent proposal becomes a proposal item with Approve & start / Dismiss and no reply", () => {
    const it = proposalItem({ id: "p1", title: "Add tests", description: "Write tests for X.", rationale: "X is untested.", size: "s", category: "tests", repoAlias: "api", repoUrl: "u", agentId: "ag1", createdAt: NOW }, AGENT);
    assert.deepEqual([it.id, it.type, it.summary, it.actions.primary?.label, it.actions.secondary.label, it.actions.reply?.label], ["proposal:p1", "proposal", "X is untested.", "Approve & start", "Dismiss", "Request changes"]);
    assert.equal(it.href, "/agents/ag1#approvals");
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
    assert.equal(it.actions.primary?.label, "Remember");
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
    assert.deepEqual(inboxCounts(items), { all: 2, approval: 1, flagged: 0, proposal: 0, review: 1, question: 0, update: 0 });
    assert.deepEqual(inboxSources(items).map((s) => [s.key, s.count]), [["ag1", 1], ["tasks", 1]]);
    assert.equal((openItemsByAgent(items, "waiting").get("ag1") ?? 0) + (openItemsByAgent(items, "review").get("ag1") ?? 0), 1);
    const review = itemsForTask(task(), AGENT);
    assert.deepEqual([openItemsByAgent(review, "waiting").get(AGENT.id), openItemsByAgent(review, "review").get(AGENT.id)], [undefined, 1], "finished work isn't waiting on a decision");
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
    assert.equal(feedbackProblem(review.actions.primary!, ""), null);
  });
});

describe("agents' updates", () => {
  const update = (p: Partial<Parameters<typeof agentUpdateItem>[0]> = {}) => agentUpdateItem(
    { id: "c1", update: "Traffic is up 12% this week.", updateKind: "report", finishedAt: new Date("2026-12-21T14:00:00Z"), hasProposals: false, hasNotes: false, ...p },
    AGENT,
  );
  const review = itemsForTask(task(), AGENT)[0]; // older than the update

  it("carries the agent, the text, the time and a link to the full cycle, with Dismiss as the only action", () => {
    const u = update();
    assert.deepEqual([u.id, u.type, u.title, u.summary], ["agent_update:c1", "update", "Update from Docs bot", "Traffic is up 12% this week."]);
    assert.equal(u.agent?.name, "Docs bot");
    assert.equal(u.createdAt, "2026-12-21T14:00:00.000Z");
    assert.equal(u.href, "/agents/ag1#cycle-c1");
    assert.equal(u.tone, "info");
    assert.equal(u.preview, null);
    assert.equal(actionFor(u, "approve"), null);
    assert.equal(actionFor(u, "reply"), null);
    assert.equal(actionFor(u, "reject")?.label, "Dismiss");
  });

  it("links to the agent's tabs when the cycle created proposals or notes", () => {
    const u = update({ hasProposals: true, hasNotes: true });
    assert.deepEqual(u.preview?.kind === "links" && u.preview.items.map((l) => l.href), ["/agents/ag1#approvals", "/agents/ag1#memory"]);
  });

  it("says so in the title when a cycle failed or the agent is blocked", () => {
    assert.deepEqual([update({ updateKind: "failed" }).title, update({ updateKind: "failed" }).tone], ["Docs bot ran into a problem", "bad"]);
    assert.deepEqual([update({ updateKind: "blocked" }).title, update({ updateKind: "blocked" }).tag], ["Docs bot is blocked", "Blocked"]);
  });

  it("stays below the items that need a decision, in its own group, even when newer", () => {
    const items = sortInbox([update(), review]);
    assert.deepEqual(items.map((i) => i.id), ["review:t1", "agent_update:c1"]);
    assert.deepEqual(groupByDay(items, NOW).map((g) => g.label), ["Today", "Updates"]);
  });

  it("counts as an item and as unread, never as needing the user", () => {
    const items = [update(), review];
    const counts = inboxCounts(items);
    assert.deepEqual([counts.all, counts.update, needsYouTotal(counts)], [2, 1, 1]);
    assert.equal(unreadCount(applyReadState(items, new Map())), 2);
    assert.equal(needsDecision(items[0]), false);
    assert.equal(openItemsByAgent([update()], "waiting").size, 0);
    assert.equal(waitingByAgent([update()]).size, 0);
    assert.equal(inboxSummary(counts, { unread: 2 }), "2 unread · 1 needs you · 1 to review · 1 update");
    assert.equal(inboxSummary(inboxCounts([update()]), { unread: 1 }), "1 unread · nothing needs you · 1 update");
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
    assert.equal(it1.actions.primary?.feedback, "optional");
    assert.equal(it1.href, "/tasks/t1");
    assert.match(it1.body ?? "", /\+ Shorter sentences/);
    assert.deepEqual(parseInboxId(it1.id), { kind: "voice_rule", ref: "vs1" });
    const over = voiceRuleItem({ ...base, taskId: null, charsAfter: 3500 });
    assert.equal(over.tone, "bad");
    assert.equal(over.href, "/skills/voice");
  });
});

function chatRow(p: Partial<InboxChatActionRow> = {}): InboxChatActionRow {
  return {
    id: "act1",
    toolName: "delete_task",
    input: { id: "t1" },
    summary: { title: "Delete task: Document billing", lines: ["Task t1: Document billing"], destructive: true, count: 1 },
    createdAt: new Date("2026-12-21T14:00:00Z"),
    conversation: { id: "conv 1", title: "Clean up the backlog", source: "app" },
    ...p,
  };
}

describe("chat_action items (pending assistant-chat actions)", () => {
  it("is an approval with the summary, lines, destructive flag and its conversation", () => {
    const it0 = chatActionItem(chatRow(), { workload: "coding", repos: ["api"] });
    assert.equal(it0.id, "chat_action:act1");
    assert.equal(it0.kind, "chat_action");
    assert.equal(it0.type, "approval");
    assert.equal(KIND_TYPE.chat_action, "approval");
    assert.equal(it0.title, "Delete task: Document billing");
    assert.match(it0.summary, /Task t1: Document billing\. From “Clean up the backlog”/);
    assert.match(it0.body ?? "", /can't be undone[\s\S]*- Task t1: Document billing/);
    assert.equal(it0.destructive, true);
    assert.equal(it0.tone, "bad");
    assert.equal(it0.tag, "Chat action · can't be undone");
    assert.deepEqual(it0.conversation, { id: "conv 1", title: "Clean up the backlog", href: "/chat?c=conv%201", source: "app" });
    assert.equal(it0.href, "/chat?c=conv%201");
    assert.equal(it0.createdAt, "2026-12-21T14:00:00.000Z");
    assert.equal(it0.actions.primary?.label, "Approve");
    assert.equal(it0.actions.primary?.decision, "approve");
    assert.equal(it0.actions.secondary.label, "Reject");
    assert.equal(it0.actions.secondary.feedback, "none");
    assert.equal(it0.actions.reply, null);
    assert.equal(it0.workload, "coding");
    assert.deepEqual(it0.repos, ["api"]);
    assert.deepEqual(parseInboxId("chat_action:act1"), { kind: "chat_action", ref: "act1" });
  });

  it("a bulk create says how many, and isn't destructive", () => {
    const it0 = chatActionItem(chatRow({
      toolName: "create_tasks",
      summary: { title: "Create 3 tasks in the backlog", lines: ["A: api", "B: web", "C: api", "D"], destructive: false, count: 3 },
    }));
    assert.equal(it0.actions.primary?.label, "Approve 3");
    assert.equal(it0.destructive, false);
    assert.equal(it0.tone, "needs");
    assert.match(it0.summary, /A: api · B: web · C: api · \+1 more/);
    // No summary stored: the tool name stands in.
    assert.equal(chatActionItem(chatRow({ summary: null })).title, "delete_task");
  });

  it("sorts with the other items, newest first, and counts as an approval", () => {
    const review = itemsForTask(task(), null)[0]; // 09:00
    const chat = chatActionItem(chatRow()); // 14:00Z
    const sorted = sortInbox([review, chat]);
    assert.deepEqual(sorted.map((i) => i.kind), ["chat_action", "review"]);
    const c = inboxCounts(sorted);
    assert.equal(c.all, 2);
    assert.equal(c.approval, 1);
    assert.equal(c.review, 1);
    assert.equal(inboxSummary(c), "2 need you · 1 to approve · 1 to review");
  });

  it("chatActionTargets: workloads and repos of created tasks, repository tools, task ids", () => {
    assert.deepEqual(chatActionTargets("create_tasks", { tasks: [
      { description: "x", repos: ["https://github.com/acme/api.git"] },
      { description: "y", repos: [{ url: "git@github.com:acme/web.git" }], workload: "coding" },
      { description: "z", workload: "video" },
    ] }), { workloads: ["coding", "video"], repos: ["api", "web"], taskIds: [] });
    assert.deepEqual(chatActionTargets("remove_repository", { url: "https://github.com/acme/api" }), { workloads: ["coding"], repos: ["api"], taskIds: [] });
    assert.deepEqual(chatActionTargets("update_task", { ids: ["t1", "t2"], priority: 1 }), { workloads: [], repos: [], taskIds: ["t1", "t2"] });
    assert.deepEqual(chatActionTargets("delete_task", { id: "t9" }).taskIds, ["t9"]);
    assert.deepEqual(chatActionTargets("delete_file", { path: "x" }), { workloads: [], repos: [], taskIds: [] });
    assert.equal(singleWorkload(["coding", "coding", null]), "coding");
    assert.equal(singleWorkload(["coding", "video"]), null);
    assert.equal(singleWorkload([]), null);
  });
});

describe("workload and repository filters", () => {
  const items: InboxItem[] = [
    itemsForTask(task({ id: "c1", repos: [{ alias: "api" }] }), null)[0],
    itemsForTask(task({ id: "c2", repos: [{ alias: "web" }, { alias: "api" }] }), AGENT)[0],
    itemsForTask(task({ id: "v1", workload: "video", repos: [] }), null)[0],
    chatActionItem(chatRow({ id: "a1" }), { workload: "coding", repos: ["web"] }),
    chatActionItem(chatRow({ id: "a2" })), // unknown workload
  ];
  const ids = (xs: InboxItem[]) => xs.map((i) => i.id).sort();

  it("items carry their task's workload and repos", () => {
    assert.equal(items[0].workload, "coding");
    assert.deepEqual(items[1].repos, ["web", "api"]);
    assert.equal(items[2].workload, "video");
    assert.deepEqual(items[2].repos, []);
    assert.equal(items[0].task?.repos[0], "api");
  });

  it("workload narrows; repo narrows and drops items with no repo; they combine with type and source", () => {
    assert.deepEqual(ids(filterInbox(items, { workload: "coding" })), ["chat_action:a1", "review:c1", "review:c2"]);
    assert.deepEqual(ids(filterInbox(items, { workload: "video" })), ["review:v1"]);
    assert.deepEqual(ids(filterInbox(items, { repo: "api" })), ["review:c1", "review:c2"]);
    assert.deepEqual(ids(filterInbox(items, { repo: "web" })), ["chat_action:a1", "review:c2"]);
    assert.deepEqual(ids(filterInbox(items, { workload: "coding", repo: "web", type: "approval" })), ["chat_action:a1"]);
    assert.deepEqual(ids(filterInbox(items, { workload: "coding", repo: "api", source: "ag1" })), ["review:c2"]);
    assert.deepEqual(ids(filterInbox(items, { workload: "video", repo: "api" })), []);
    assert.equal(filterInbox(items, { workload: "all", repo: "all" }).length, items.length);
  });

  it("options: enabled workloads with counts, repos by count", () => {
    const enabled = [{ id: "coding", label: "Coding" }, { id: "general", label: "General" }, { id: "video", label: "Video" }];
    assert.deepEqual(inboxWorkloads(items, enabled), [
      { id: "coding", label: "Coding", count: 3 },
      { id: "general", label: "General", count: 0 },
      { id: "video", label: "Video", count: 1 },
    ]);
    assert.deepEqual(inboxRepos(items), [{ alias: "api", count: 2 }, { alias: "web", count: 2 }]);
    assert.equal(showRepoFilter(null), true);
    assert.equal(showRepoFilter("coding"), true);
    assert.equal(showRepoFilter("video"), false);
  });

  it("the header says when the list is filtered; the counts stay unfiltered", () => {
    const counts = inboxCounts(items);
    const f = { workload: "coding" };
    assert.equal(hasActiveFilter(f), true);
    assert.equal(hasActiveFilter({ type: "all", source: null, workload: "all" }), false);
    assert.equal(
      inboxSummary(counts, { unread: 4, shown: filterInbox(items, f).length, filtered: true }),
      "4 unread · 3 of 5 need you · 2 to approve · 3 to review",
    );
    assert.equal(inboxSummary(counts, { unread: 0 }), "0 unread · 5 need you · 2 to approve · 3 to review");
  });
});

describe("the Filter menu", () => {
  const items = [itemsForTask(task({ id: "t1" }), null)[0]];
  const listing = { items, counts: inboxCounts(items), sources: inboxSources(items), workloads: [{ id: "coding", label: "Coding", count: 1 }, { id: "design", label: "Design", count: 0 }] };
  const none = { type: null, agent: null, workload: null, repo: null, unread: false };

  it("leaves out empty options and filters that couldn't narrow anything", () => {
    const keys = inboxFilterMenus(listing, none).map((m) => m.key);
    assert.ok(!keys.includes("type") && !keys.includes("workload") && !keys.includes("agent"));
    const two = inboxFilterMenus({ ...listing, workloads: [...listing.workloads, { id: "video", label: "Video", count: 2 }] }, none);
    assert.deepEqual(two.find((m) => m.key === "workload")?.options.map((o) => o.value), ["coding", "video"]);
  });

  it("keeps a picked value even with no items left, and drops Repository for other workloads", () => {
    const menus = inboxFilterMenus(listing, { ...none, workload: "design", agent: "gone" });
    assert.deepEqual(menus.map((m) => [m.key, m.value]), [["workload", "design"], ["agent", "gone"]]);
    assert.deepEqual(menus[1].options.at(-1), { value: "gone", label: "gone", count: 0 });
  });
});

describe("filters in the URL", () => {
  it("parse and serialise round-trip; junk is dropped", () => {
    const f = parseInboxFilters(new URLSearchParams("type=approval&workload=coding&repo=api&unread=1&agent=ag1"));
    assert.deepEqual(f, { type: "approval", agent: "ag1", workload: "coding", repo: "api", unread: true });
    assert.equal(inboxFilterQuery(f), "type=approval&agent=ag1&workload=coding&repo=api");
    assert.deepEqual(parseInboxFilters(new URLSearchParams(inboxFilterQuery(f))), f);
    assert.deepEqual(parseInboxFilters({ type: "nope", workload: "all", unread: "0", repo: ["web", "x"] }), { type: null, agent: null, workload: null, repo: "web", unread: false });
    assert.equal(inboxFilterQuery({}), "");
  });

  it("opens on Unread; only All is in the URL", () => {
    assert.equal(parseInboxFilters({}).unread, true);
    assert.equal(inboxFilterQuery(parseInboxFilters({})), "");
    const all = { ...parseInboxFilters({}), unread: false };
    assert.equal(inboxFilterQuery(all), "unread=0");
    assert.deepEqual(parseInboxFilters(new URLSearchParams("unread=0")), all);
  });

  it("active filters become removable chips", () => {
    const chips = activeFilterChips(
      { type: "approval", agent: "tasks", workload: "coding", repo: "api", unread: true },
      { workload: (id) => (id === "coding" ? "Coding" : id) },
    );
    assert.deepEqual(chips, [
      { key: "unread", label: "Unread" },
      { key: "type", label: "Approvals" },
      { key: "workload", label: "Workload: Coding" },
      { key: "repo", label: "Repo: api" },
      { key: "agent", label: "From: Tasks" },
    ]);
  });
});

describe("read / unread", () => {
  const items = [itemsForTask(task({ id: "t1" }), null)[0], chatActionItem(chatRow({ id: "a1" }))];

  it("new items are unread; a mark at the item's version reads it; a changed item is unread again", () => {
    assert.equal(unreadCount(applyReadState(items, new Map())), 2);
    const read = applyReadState(items, new Map([["review:t1", inboxItemVersion(items[0])]]));
    assert.deepEqual(read.map((i) => i.read), [true, false]);
    assert.equal(unreadCount(read), 1);
    // The task finished again (new version): the old mark no longer counts.
    const again = itemsForTask(task({ id: "t1", updatedAt: new Date("2026-12-21T13:00:00") }), null);
    assert.equal(applyReadState(again, new Map([["review:t1", inboxItemVersion(items[0])]]))[0].read, false);
  });

  it("the Unread filter combines with the others; Mark all as read takes the shown unread ids", () => {
    const read = applyReadState(items, new Map([["review:t1", inboxItemVersion(items[0])]]));
    assert.deepEqual(filterInbox(read, { unread: true }).map((i) => i.id), ["chat_action:a1"]);
    assert.deepEqual(filterInbox(read, { unread: true, type: "review" }), []);
    const opened = read.find((i) => i.read)!;
    assert.ok(filterInbox(read, { unread: true, keep: new Set([opened.id]) }).some((i) => i.id === opened.id), "an opened item stays");
    assert.deepEqual(idsToMarkRead(read), ["chat_action:a1"]);
    assert.deepEqual(idsToMarkRead(filterInbox(read, { type: "review" })), []);
  });

  it("u toggles read; the split view's dwell is short but longer than a j/k skim", () => {
    assert.deepEqual(inboxKeyAction({ key: "u" }), { type: "toggle_read" });
    assert.equal(inboxKeyAction({ key: "u", targetIsEditable: true }), null);
    assert.ok(READ_DWELL_MS >= 1000 && READ_DWELL_MS <= 3000);
  });
});

describe("task results", () => {
  it("prefers the agent's last message, else the changes summary, else none", () => {
    assert.deepEqual(taskResult({ agentResult: "Done: **3 files**.", changesSummary: "# PR" }), { source: "agent", text: "Done: **3 files**.", truncated: false, length: 18 });
    assert.equal(taskResult({ agentResult: "  ", changesSummary: "# PR: x" })?.source, "changes");
    assert.equal(taskResult({ agentResult: null, changesSummary: null }), null);
    assert.equal(taskResult({}), null);
  });

  it("clips a long result to the preview limit and says so", () => {
    const long = "word ".repeat(1000);
    const r = taskResult({ agentResult: long }, RESULT_PREVIEW_LIMIT)!;
    assert.ok(r.truncated);
    assert.ok(r.text.length <= RESULT_PREVIEW_LIMIT + 1);
    assert.ok(r.text.endsWith("…"));
    assert.equal(r.length, long.trim().length);
    assert.equal(taskResult({ agentResult: long })!.truncated, false);
  });

  it("closes a code fence the clip cut through", () => {
    const md = `Intro\n\n\`\`\`ts\n${"const a = 1;\n".repeat(50)}\`\`\``;
    const out = clipMarkdown(md, 100);
    assert.equal((out.match(/^\`\`\`/gm) ?? []).length, 2);
  });

  it("collapses long or clipped results", () => {
    assert.equal(resultIsLong({ text: "short", truncated: false }), false);
    assert.equal(resultIsLong({ text: "short", truncated: true }), true);
    assert.equal(resultIsLong({ text: "x".repeat(601), truncated: false }), true);
    assert.equal(resultIsLong({ text: "a\n".repeat(12), truncated: false }), true);
    assert.equal(resultLabel({ source: "agent" }), "Task result");
    assert.equal(resultLabel({ source: "changes" }), "Changes summary");
  });

  it("sets results on task-linked items only, null when the task has none, and skips a copy of the body", () => {
    const review = itemsForTask(task({ id: "t1" }), null)[0];
    const stage = itemsForTask(task({ id: "t2", status: "awaiting_approval", teamProgress: progress }), null)[0];
    const other = itemsForTask(task({ id: "t3" }), null)[0];
    const prop = proposalItem({ id: "p1", title: "P", description: "d", rationale: "r", size: "S", category: "c", repoAlias: "api", repoUrl: "", agentId: null, createdAt: NOW }, null);
    const results = new Map([
      ["t1", taskResult({ agentResult: "All done — see the PR." })],
      // The stage's own output: the body shows it already.
      ["t2", taskResult({ agentResult: "Plan: three steps.\n\nDetails…" })],
    ]);
    const [r, s2, o, p] = withTaskResults([review, stage, other, prop], results);
    assert.equal(r.result?.text, "All done — see the PR.");
    assert.equal(s2.result, null);
    assert.equal(o.result, null);
    assert.equal("result" in p, false);
  });

  it("drops a changes summary the review body already shows", () => {
    const review = itemsForTask(task(), null)[0];
    const [r] = withTaskResults([review], new Map([["t1", taskResult({ changesSummary: task().prSummary })]]));
    assert.equal(r.result, null);
  });
});
