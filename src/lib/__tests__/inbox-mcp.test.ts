// The Inbox through the MCP server against a throwaway database: list_inbox (filters, needsYou and
// counts), get_inbox_item (full content, context, which decisions need feedback) and
// decide_inbox_item for every kind of item, plus the self-approval guard — a task run's own MCP
// session (ctx.callerTaskId, from its per-run token) can't decide its own items, through
// decide_inbox_item or the underlying approve_team_stage / decide_tool_request / review_task /
// decide_approval_request tools.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-inbox-mcp-");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

async function call(name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access: "write", ctx },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text: string = result.content?.[0]?.text ?? result.message ?? "";
  let data: unknown = result.structuredContent;
  if (data === undefined) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: Boolean(result.isError) || "code" in result, data: data as any, text };
}

const PROGRESS = JSON.stringify({
  teamId: "tm", teamName: "Ship it", startedAt: "2026-12-21T08:00:00Z", finishedAt: null,
  stages: [
    { memberId: "m1", name: "Planner", status: "awaiting_approval", startedAt: null, finishedAt: "2026-12-21T10:00:00Z", note: null, requiresApproval: true, output: "Plan: three steps.\n\nThe full plan, in detail." },
    { memberId: "m2", name: "Implementer", status: "pending", startedAt: null, finishedAt: null, note: null },
  ],
});

const TOOL_REQUEST = JSON.stringify({
  items: [{ kind: "pip", spec: "whisperx==3.3.1", name: "whisperx", reason: "Needed for timestamps." }],
  status: "pending", requestedAt: "2026-12-21T11:00:00Z",
});

async function newAgent(name = "Docs keeper") {
  return prisma.agent.create({ data: { name, goal: "Document every endpoint" } });
}

async function newTask(data: Record<string, unknown> = {}) {
  return prisma.task.create({ data: { title: "A task", description: "Do it", ...data } });
}

const reviewTask = (data: Record<string, unknown> = {}) =>
  newTask({ title: "Document billing", status: "completed", reviewStatus: "in_review", prSummary: "## Summary\n\nAdded docs for 4 endpoints.", ...data });
const stageTask = (data: Record<string, unknown> = {}) => newTask({ title: "Ship the feature", status: "awaiting_approval", teamProgress: PROGRESS, ...data });
const toolTask = (data: Record<string, unknown> = {}) => newTask({ title: "Transcribe", status: "awaiting_approval", toolRequest: TOOL_REQUEST, ...data });

async function newProposal(agentId: string | null) {
  return prisma.taskProposal.create({
    data: { repoUrl: "https://github.com/acme/api.git", repoKey: "github.com/acme/api", repoAlias: "api", title: "Document /orders", description: "Write the docs for /orders in full.", rationale: "Undocumented.", agentId },
  });
}

before(async () => {
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.approvalRequest.deleteMany({});
  await prisma.voiceSuggestion.deleteMany({});
  await prisma.agentMemoryNote.deleteMany({});
  await prisma.agentCycle.deleteMany({});
  await prisma.taskProposal.deleteMany({});
  await prisma.taskLog.deleteMany({});
  await prisma.taskRepo.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.agent.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("agents' updates", () => {
  const newUpdate = (agentId: string, data: Record<string, unknown> = {}) =>
    prisma.agentCycle.create({ data: { agentId, trigger: "schedule", status: "completed", update: "Signups doubled this week.", updateKind: "report", finishedAt: new Date(), ...data } });

  it("are listed after what needs a decision, count as unread but not in needsYou, and filter by type", async () => {
    const agent = await newAgent();
    const stage = await stageTask();
    const cycle = await newUpdate(agent.id, { actions: JSON.stringify([{ type: "proposal", id: "p1", title: "Write a post" }]) });
    const r = await call("list_inbox", {});
    assert.deepEqual(r.data.items.map((i: { id: string }) => i.id), [`team_stage:${stage.id}`, `agent_update:${cycle.id}`]);
    assert.deepEqual([r.data.needsYou, r.data.unread, r.data.counts.all, r.data.counts.update], [1, 2, 2, 1]);
    const only = await call("list_inbox", { type: "update" });
    assert.deepEqual(only.data.items.map((i: { id: string }) => i.id), [`agent_update:${cycle.id}`]);
    assert.deepEqual(only.data.items[0].preview.items.map((l: { href: string }) => l.href), [`/agents/${agent.id}#approvals`]);
    const details = await call("get_agent", { id: agent.id });
    assert.deepEqual([details.data.inboxCount, details.data.waiting.total, details.data.liveStatus.state], [0, 0, "idle"]);

    // The nav badge is the unread count; "needs you" leaves the update out.
    const { loadShellData } = await import("../shell-store");
    const shell = await loadShellData();
    assert.deepEqual([shell.inboxUnread, shell.needsYouCount], [2, 1]);
  });

  it("can be marked read, which leaves it in the Inbox", async () => {
    const cycle = await newUpdate((await newAgent()).id);
    const { markInboxRead } = await import("../inbox-store");
    const marked = await markInboxRead({ ids: [`agent_update:${cycle.id}`], read: true }, { userId: null });
    assert.ok(marked.ok);
    const r = await call("list_inbox", {});
    assert.deepEqual([r.data.unread, r.data.items.length, r.data.items[0].read], [0, 1, true]);
  });

  it("get_inbox_item reads one, and it can only be dismissed", async () => {
    const cycle = await newUpdate((await newAgent()).id);
    const id = `agent_update:${cycle.id}`;
    const got = await call("get_inbox_item", { id });
    assert.equal(got.data.item.summary, "Signups doubled this week.");
    assert.deepEqual([got.data.feedback, got.data.decisions, got.data.feedbackRequired], [{ approve: null, reject: "none", reply: null }, ["reject"], false]);
    assert.equal((await call("decide_inbox_item", { id, decision: "approve" })).isError, true);
    assert.equal((await call("decide_inbox_item", { id, decision: "reply", feedback: "Thanks" })).isError, true);

    const gone = await call("decide_inbox_item", { id, decision: "reject" });
    assert.equal(gone.isError, false, gone.text);
    assert.equal((await call("list_inbox", {})).data.total, 0);
    assert.equal((await call("get_inbox_item", { id })).isError, true);
    assert.equal((await prisma.agentCycle.findUnique({ where: { id: cycle.id } })).update, "Signups doubled this week.", "it stays in the cycle history");
  });

  it("no task run can dismiss one", async () => {
    const cycle = await newUpdate((await newAgent()).id);
    const run = await newTask({ status: "running" });
    const r = await call("decide_inbox_item", { id: `agent_update:${cycle.id}`, decision: "reject" }, { callerTaskId: run.id });
    assert.equal(r.isError, true);
    assert.match(r.text, /refused/);
    assert.equal((await call("list_inbox", {})).data.total, 1);
  });
});

describe("list_inbox and get_inbox_item", () => {
  it("lists every kind with needsYou, counts by type and filters by type, agent and task", async () => {
    const agent = await newAgent();
    const review = await reviewTask({ agentId: agent.id });
    const stage = await stageTask();
    const tool = await toolTask();
    const ruled = await newTask({ title: "Email Bob", status: "awaiting_approval" });
    const request = await prisma.approvalRequest.create({
      data: { taskId: ruled.id, action: "external_message", phase: "during_run", title: "Send email to bob@x.com", details: "Hi Bob, here's your refund.", reason: "Global rule" },
    });
    const oldProposal = await newProposal(null);
    await newProposal(agent.id);
    await prisma.agentMemoryNote.create({ data: { agentId: agent.id, kind: "learned", status: "pending", text: "The API lives in api/." } });
    const voice = await prisma.voiceSuggestion.create({ data: { rule: "Use British spelling.", origin: "feedback", feedback: "colour, not color" } });

    const r = await call("list_inbox", {});
    assert.equal(r.isError, false, r.text);
    const ids = r.data.items.map((i: { id: string }) => i.id).sort();
    assert.deepEqual(ids, [
      `proposal:${oldProposal.id}`, `rule_approval:${request.id}`,
      `team_stage:${stage.id}`, `tool_request:${tool.id}`, `voice_rule:${voice.id}`,
    ].sort());
    assert.equal(r.data.needsYou, 5);
    assert.deepEqual(r.data.counts, { all: 5, approval: 4, flagged: 0, proposal: 1, review: 0, question: 0, update: 0 });
    // Finished work waits in In Review, not in the Inbox; it is only listed when asked for.
    const reviews = await call("list_inbox", { type: "review" });
    assert.deepEqual(reviews.data.items.map((i: { id: string }) => i.id), [`review:${review.id}`]);
    const details = await call("get_agent", { id: agent.id });
    assert.deepEqual([details.data.inboxCount, details.data.reviewCount, details.data.liveStatus.state], [0, 1, "needs_you"]);

    const approvals = await call("list_inbox", { type: "approval" });
    assert.equal(approvals.data.items.length, 4);
    assert.equal(approvals.data.needsYou, 5, "needsYou counts every open item, whatever the filter");
    const mine = await call("list_inbox", { agent: agent.id });
    assert.deepEqual(mine.data.items, [], "what waits on the agent's page isn't in the Inbox");
    const forTask = await call("list_inbox", { task: stage.id });
    assert.deepEqual(forTask.data.items.map((i: { id: string }) => i.id), [`team_stage:${stage.id}`]);
    assert.equal((await call("list_inbox", { status: "open" })).data.total, 5);
    assert.equal((await call("list_inbox", { status: "done" })).isError, true);
    assert.equal((await call("list_inbox", { type: "nope" })).isError, true);
  });

  it("keeps an agent's proposals and memory notes out of the Inbox and counts each once on its page", async () => {
    const { countInbox, listAgentApprovals, markInboxRead } = await import("../inbox-store");
    const { loadShellData } = await import("../shell-store");
    const agent = await newAgent();
    const proposal = await newProposal(agent.id);
    const planned = await prisma.taskProposal.create({
      data: { repoUrl: "", repoKey: "", repoAlias: "", title: "Planned", description: "Do it.", rationale: "Next step.", agentId: agent.id, taskPlan: "{}" },
    });
    const note = await prisma.agentMemoryNote.create({ data: { agentId: agent.id, kind: "learned", status: "pending", text: "The API lives in api/." } });
    const proposalIds = [`proposal:${proposal.id}`, `proposal:${planned.id}`].sort();

    // Not in the Inbox: list, total, badge.
    const listed = await call("list_inbox", {});
    assert.deepEqual([listed.data.items, listed.data.needsYou, listed.data.unread, listed.data.counts.all, listed.data.sources], [[], 0, 0, 0, []]);
    assert.equal(await countInbox(), 0);
    const shell = await loadShellData(null);
    assert.deepEqual([shell.needsYouCount, shell.inboxUnread], [0, 0]);
    assert.equal(shell.agents.find((a: { id: string }) => a.id === agent.id)?.needsYou, true, "the Agents badge still says so");

    // The proposals are the Approvals tab, the note is counted for the Memory tab only.
    const approvals = await listAgentApprovals(agent.id, undefined, { userId: null });
    assert.deepEqual(approvals.map((i) => i.id).sort(), proposalIds);
    const details = (await call("get_agent", { id: agent.id })).data;
    assert.deepEqual(details.waiting, { total: 3, approvals: 2, memoryNotes: 1, other: 0 });
    assert.deepEqual([details.memory.pending, details.inboxCount, details.liveStatus.state, details.liveStatus.detail], [1, 0, "needs_you", "3 waiting for you"]);

    // They're listed by their own tools, and their ids still open.
    const own = await call("list_task_proposals", { agentId: agent.id });
    assert.deepEqual(own.data.proposals.map((p: { id: string }) => `proposal:${p.id}`).sort(), proposalIds);
    const memory = await call("get_agent_memory", { id: agent.id });
    assert.deepEqual(memory.data.pending.map((n: { id: string }) => n.id), [note.id]);
    for (const id of [...proposalIds, `memory_note:${note.id}`]) {
      const one = await call("get_inbox_item", { id });
      assert.equal(one.isError, false, one.text);
      assert.equal(one.data.item.id, id);
    }

    // A read mark on the Approvals tab sticks, and leaves the Inbox badge alone.
    const stage = await stageTask({ agentId: agent.id });
    const marked = await markInboxRead({ ids: [`proposal:${proposal.id}`] }, { userId: null });
    assert.deepEqual(marked.ok && [marked.value.updated, marked.value.unread], [1, 1], "only the team stage is unread in the Inbox");
    const after = await listAgentApprovals(agent.id, undefined, { userId: null });
    assert.equal(after.find((i) => i.id === `proposal:${proposal.id}`)?.read, true);
    // Another kind of approval from the agent is in the Inbox and on the tab, counted once for the agent.
    assert.deepEqual((await call("list_inbox", { agent: agent.id })).data.items.map((i: { id: string }) => i.id), [`team_stage:${stage.id}`]);
    const both = (await call("get_agent", { id: agent.id })).data;
    assert.deepEqual([both.waiting, both.inboxCount], [{ total: 4, approvals: 3, memoryNotes: 1, other: 0 }, 1]);
  });

  it("returns one item in full: body, preview, agent/task context, actions and feedback rules", async () => {
    const agent = await newAgent();
    const stage = await stageTask({ agentId: agent.id });
    const r = await call("get_inbox_item", { id: `team_stage:${stage.id}` });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.item.kind, "team_stage");
    assert.ok(r.data.item.body.includes("The full plan, in detail."));
    assert.equal(r.data.item.preview.kind, "steps");
    assert.equal(r.data.item.agent.id, agent.id);
    assert.equal(r.data.item.task.id, stage.id);
    assert.deepEqual(r.data.feedback, { approve: "optional", reject: "required", reply: "required" });
    assert.equal(r.data.feedbackRequired, true);
    assert.deepEqual(r.data.decisions, ["approve", "reject", "reply"]);

    const note = await prisma.agentMemoryNote.create({ data: { agentId: agent.id, kind: "learned", status: "pending", text: "Use pnpm." } });
    const n = await call("get_inbox_item", { id: `memory_note:${note.id}` });
    assert.deepEqual(n.data.feedback, { approve: "none", reject: "none", reply: null });
    assert.equal(n.data.feedbackRequired, false);
    assert.deepEqual(n.data.decisions, ["approve", "reject"]);

    const missing = await call("get_inbox_item", { id: `review:${stage.id}` });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /No open Inbox item/);
    assert.equal((await call("get_inbox_item", { id: "nonsense" })).isError, true);
  });
});

describe("task results", () => {
  it("list_inbox sends each task's result as a preview, get_inbox_item in full; none for items with no task", async () => {
    const agent = await newAgent();
    const review = await reviewTask({ agentId: agent.id });
    const long = `## Done\n\n${"Wrote the docs for every billing endpoint. ".repeat(80).trim()}`;
    const t0 = Date.now();
    await prisma.taskLog.createMany({ data: [
      { taskId: review.id, level: "system", content: "Starting task: Document billing", createdAt: new Date(t0 - 3000) },
      { taskId: review.id, level: "info", content: "Looking around…", createdAt: new Date(t0 - 2000) },
      { taskId: review.id, level: "info", content: long, createdAt: new Date(t0 - 1000) },
    ] });
    // A review with only a changes summary: the body shows it already, so no separate result.
    const plain = await reviewTask({ title: "Plain" });
    // A follow-up run that hasn't answered yet: the earlier run's answer isn't shown as this one's.
    const stage = await stageTask();
    await prisma.taskLog.createMany({ data: [
      { taskId: stage.id, level: "system", content: "Starting task: Ship", createdAt: new Date(t0 - 5000) },
      { taskId: stage.id, level: "info", content: "Old answer", createdAt: new Date(t0 - 4000) },
      { taskId: stage.id, level: "system", content: "Resuming task: Ship", createdAt: new Date(t0 - 3000) },
    ] });
    const proposal = await newProposal(null);

    const r = await call("list_inbox", {});
    assert.equal(r.isError, false, r.text);
    const reviews = await call("list_inbox", { type: "review" });
    const byId = new Map([...r.data.items, ...reviews.data.items].map((i: { id: string }) => [i.id, i]));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (byId.get(`review:${review.id}`) as any).result;
    assert.equal(res.source, "agent");
    assert.equal(res.truncated, true);
    assert.ok(res.text.length <= 1501 && res.text.startsWith("## Done"));
    assert.equal(res.length, long.length);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal((byId.get(`review:${plain.id}`) as any).result, null);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal((byId.get(`team_stage:${stage.id}`) as any).result, null);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal("result" in (byId.get(`proposal:${proposal.id}`) as any), false);

    const one = await call("get_inbox_item", { id: `review:${review.id}` });
    assert.equal(one.isError, false, one.text);
    assert.equal(one.data.item.result.text, long);
    assert.equal(one.data.item.result.truncated, false);
  });
});

describe("decide_inbox_item", () => {
  it("decides a team stage, requiring feedback for a revision", async () => {
    const stage = await stageTask();
    const noFeedback = await call("decide_inbox_item", { id: `team_stage:${stage.id}`, decision: "reject" });
    assert.equal(noFeedback.isError, true);
    assert.match(noFeedback.text, /feedback is required/);
    const r = await call("decide_inbox_item", { id: `team_stage:${stage.id}`, decision: "approve", feedback: "Go ahead." });
    assert.equal(r.isError, false, r.text);
    assert.match(r.data.message, /Approved “Planner”/);
    assert.equal((await prisma.task.findUnique({ where: { id: stage.id } })).status, "pending");
    assert.equal((await call("list_inbox", {})).data.needsYou, 0);
  });

  it("declines a tool request", async () => {
    const tool = await toolTask();
    const r = await call("decide_inbox_item", { id: `tool_request:${tool.id}`, decision: "reject", feedback: "Use the existing transcription." });
    assert.equal(r.isError, false, r.text);
    assert.match(r.data.message, /Declined/);
    const row = await prisma.task.findUnique({ where: { id: tool.id } });
    assert.equal(row.status, "pending");
    assert.equal(JSON.parse(row.toolRequest).status, "denied");
  });

  it("requests changes on a review (feedback required) and replies to its agent", async () => {
    const review = await reviewTask();
    const noFeedback = await call("decide_inbox_item", { id: `review:${review.id}`, decision: "reject" });
    assert.equal(noFeedback.isError, true);
    assert.match(noFeedback.text, /Feedback is required/);
    const noReply = await call("decide_inbox_item", { id: `review:${review.id}`, decision: "reply" });
    assert.equal(noReply.isError, true);
    assert.match(noReply.text, /Write a reply first/);
    const r = await call("decide_inbox_item", { id: `review:${review.id}`, decision: "reject", feedback: "Add an error example." });
    assert.equal(r.isError, false, r.text);
    assert.match(r.data.message, /Changes requested/);
    assert.equal((await prisma.task.findUnique({ where: { id: review.id } })).status, "pending");
  });

  it("decides a rule approval request: reject needs a reason, approve lets the task carry on", async () => {
    const t = await newTask({ status: "awaiting_approval" });
    const req = await prisma.approvalRequest.create({ data: { taskId: t.id, action: "public_post", phase: "during_run", title: "Post a reel", reason: "Global rule" } });
    const noReason = await call("decide_inbox_item", { id: `rule_approval:${req.id}`, decision: "reject" });
    assert.equal(noReason.isError, true);
    assert.match(noReason.text, /Say why/);
    const r = await call("decide_inbox_item", { id: `rule_approval:${req.id}`, decision: "approve" });
    assert.equal(r.isError, false, r.text);
    assert.equal((await prisma.approvalRequest.findUnique({ where: { id: req.id } })).status, "approved");
  });

  it("lists and dismisses a proposal with no agent (left by the removed repo scans)", async () => {
    const p = await newProposal(null);
    const id = `proposal:${p.id}`;
    const listed = await call("list_inbox", { type: "proposal" });
    assert.deepEqual(listed.data.items.map((i: { id: string; agent: unknown }) => [i.id, i.agent]), [[id, null]]);
    const r = await call("decide_inbox_item", { id, decision: "reject" });
    assert.equal(r.isError, false, r.text);
    assert.equal((await prisma.taskProposal.findUnique({ where: { id: p.id } })).status, "dismissed");
  });

  it("approving a proposal enables and queues its task straight away", async () => {
    const agent = await newAgent();
    const p = await newProposal(agent.id);
    const r = await call("decide_inbox_item", { id: `proposal:${p.id}`, decision: "approve" });
    assert.equal(r.isError, false, r.text);
    const accepted = await prisma.taskProposal.findUnique({ where: { id: p.id } });
    const task = await prisma.task.findUnique({ where: { id: accepted.taskId } });
    assert.deepEqual([task.isEnabled, task.status, task.agentId], [true, "pending", agent.id]);
  });

  it("a reply on a proposal asks for changes: it leaves the list until it's rewritten, and an agent's run can't ask", async () => {
    const agent = await prisma.agent.create({ data: { name: "Reviser", goal: "g" } });
    const p = await newProposal(agent.id);
    const id = `proposal:${p.id}`;
    const run = await prisma.task.create({ data: { title: "cycle", description: "d", agentId: agent.id } });
    assert.ok((await call("decide_inbox_item", { id, decision: "reply", feedback: "Smaller" }, { callerTaskId: run.id })).isError);
    assert.ok((await call("decide_inbox_item", { id, decision: "reply" })).isError);
    const r = await call("decide_inbox_item", { id, decision: "reply", feedback: "Smaller" });
    assert.equal(r.isError, false, r.text);
    assert.equal((await prisma.taskProposal.findUnique({ where: { id: p.id } })).status, "revising");
    assert.ok((await call("get_inbox_item", { id })).isError);
  });

  it("dismisses a proposal, saves a memory note and dismisses a voice rule", async () => {
    const agent = await newAgent();
    const p = await newProposal(agent.id);
    const dismissed = await call("decide_inbox_item", { id: `proposal:${p.id}`, decision: "reject", feedback: "Not now." });
    assert.equal(dismissed.isError, false, dismissed.text);
    assert.equal((await prisma.taskProposal.findUnique({ where: { id: p.id } })).status, "dismissed");

    const note = await prisma.agentMemoryNote.create({ data: { agentId: agent.id, kind: "learned", status: "pending", text: "Use pnpm." } });
    const saved = await call("decide_inbox_item", { id: `memory_note:${note.id}`, decision: "approve" });
    assert.equal(saved.isError, false, saved.text);
    assert.equal((await prisma.agentMemoryNote.findUnique({ where: { id: note.id } })).status, "active");

    const v = await prisma.voiceSuggestion.create({ data: { rule: "Use British spelling.", origin: "feedback" } });
    const voice = await call("decide_inbox_item", { id: `voice_rule:${v.id}`, decision: "reject" });
    assert.equal(voice.isError, false, voice.text);
    assert.equal((await prisma.voiceSuggestion.findUnique({ where: { id: v.id } })).status, "dismissed");
  });

  it("rejects bad ids and decisions", async () => {
    assert.equal((await call("decide_inbox_item", { id: "nope", decision: "approve" })).isError, true);
    const t = await reviewTask();
    assert.equal((await call("decide_inbox_item", { id: `review:${t.id}`, decision: "maybe" })).isError, true);
  });
});

describe("self-approval guard", () => {
  it("refuses a task run deciding its own item, through the Inbox and the underlying tools", async () => {
    const review = await reviewTask();
    const own = { callerTaskId: review.id };
    const inbox = await call("decide_inbox_item", { id: `review:${review.id}`, decision: "approve" }, own);
    assert.equal(inbox.isError, true);
    assert.match(inbox.text, new RegExp(`decide_inbox_item refused: this MCP session belongs to task ${review.id}, which is the task this decision is about`));
    assert.match(inbox.text, /never approve or decide its own requests/);
    const direct = await call("review_task", { id: review.id, decision: "approve" }, own);
    assert.equal(direct.isError, true);
    assert.match(direct.text, /review_task refused/);

    // A subtask of the task is the same request.
    const sub = await newTask({ parentTaskId: review.id });
    const fromSub = await call("review_task", { id: review.id, decision: "approve" }, { callerTaskId: sub.id });
    assert.match(fromSub.text, /is a subtask of the task this decision is about/);

    const stage = await stageTask();
    assert.match((await call("approve_team_stage", { id: stage.id, decision: "approve" }, { callerTaskId: stage.id })).text, /approve_team_stage refused/);
    const tool = await toolTask();
    assert.match((await call("decide_tool_request", { id: tool.id, decision: "deny" }, { callerTaskId: tool.id })).text, /decide_tool_request refused/);

    const req = await prisma.approvalRequest.create({ data: { taskId: tool.id, action: "public_post", phase: "during_run", title: "Post", reason: "Global rule" } });
    assert.match((await call("decide_approval_request", { id: req.id, decision: "approve" }, { callerTaskId: tool.id })).text, /decide_approval_request refused/);
    assert.match((await call("decide_inbox_item", { id: `rule_approval:${req.id}`, decision: "approve" }, { callerTaskId: tool.id })).text, /decide_inbox_item refused/);

    // Nothing changed.
    assert.equal((await prisma.task.findUnique({ where: { id: review.id } })).reviewStatus, "in_review");
    assert.equal((await prisma.task.findUnique({ where: { id: stage.id } })).status, "awaiting_approval");
    assert.equal((await prisma.approvalRequest.findUnique({ where: { id: req.id } })).status, "pending");

    // Another (non-agent) task, and the user (no run token), may decide it.
    const other = await newTask({ title: "Unrelated" });
    const allowed = await call("approve_team_stage", { id: stage.id, decision: "approve" }, { callerTaskId: other.id });
    assert.equal(allowed.isError, false, allowed.text);
    const user = await call("decide_inbox_item", { id: `review:${review.id}`, decision: "reject", feedback: "More examples." });
    assert.equal(user.isError, false, user.text);
  });

  it("refuses any task or cycle of the agent that produced the item", async () => {
    const agent = await newAgent();
    const stage = await stageTask({ agentId: agent.id });
    const sibling = await newTask({ agentId: agent.id, status: "running" });
    const r = await call("approve_team_stage", { id: stage.id, decision: "approve" }, { callerTaskId: sibling.id });
    assert.equal(r.isError, true);
    assert.match(r.text, new RegExp(`is run by agent ${agent.id}, which produced this request`));
    assert.match((await call("review_task", { id: stage.id, decision: "approve" }, { callerTaskId: sibling.id })).text, /review_task refused/);

    // The agent's cycle (planning run, not itself owned) can't accept its own proposal.
    const cycleTask = await newTask({ labels: JSON.stringify(["agent-cycle"]), status: "running" });
    await prisma.agentCycle.create({ data: { agentId: agent.id, trigger: "manual", status: "planning", taskId: cycleTask.id } });
    const p = await newProposal(agent.id);
    const accept = await call("decide_inbox_item", { id: `proposal:${p.id}`, decision: "approve" }, { callerTaskId: cycleTask.id });
    assert.equal(accept.isError, true);
    assert.match(accept.text, /is run by agent .*, which produced this request/);
    assert.equal((await prisma.taskProposal.findUnique({ where: { id: p.id } })).status, "pending");

    // A different agent's run can't approve it either (agent runs never decide Inbox items).
    const otherAgent = await newAgent("Other");
    const otherRun = await newTask({ agentId: otherAgent.id, status: "running" });
    assert.match((await call("decide_inbox_item", { id: `team_stage:${stage.id}`, decision: "approve" }, { callerTaskId: otherRun.id })).text, /decide_inbox_item refused/);
  });
});
