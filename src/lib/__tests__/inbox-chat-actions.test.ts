// Assistant-chat actions as Inbox items, against a throwaway database: pending actions show up as
// chat_action items (per conversation owner), approving / rejecting from the Inbox runs or
// discards the action through the chat card's own path (src/lib/chat-action-decisions.ts) and
// posts the result into the conversation, deciding in the chat removes the item, a second
// decision is refused (also when two deciders race), stale actions answer with a clear error,
// and the counts include them. Plus the Workload / Repository / Unread filters and per-user read
// state through listInbox, the REST shape and the MCP tools.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-inbox-chat-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.TOOLS_PATH = path.join(tmp.dir, "tools");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let store: typeof import("../assistant-store");
let inbox: typeof import("../inbox-store");
let decisions: typeof import("../chat-action-decisions");
let runtime: typeof import("../assistant-runtime");
let config: McpServerConfig<unknown>;
/* eslint-enable @typescript-eslint/no-explicit-any */
let userId = "";
let otherId = "";
let nextId = 1;

const API = "https://github.com/acme/api.git";
const WEB = "https://github.com/acme/web.git";

async function call(name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
  const res = await handleMcpMessage({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, config, { access: "write", ctx });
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

/** A conversation with one pending create_tasks action (two coding tasks) for `owner`. */
async function pendingCreate(owner: string | null = userId, repos: string[] = [API, WEB]) {
  const conv = await store.createConversation(owner, "Plan the sprint");
  const tasks = repos.map((r, i) => ({ title: `Upgrade Node ${i}`, description: "Upgrade Node", repos: [r] }));
  const action = await store.createAction(conv.id, conv.generation, `tu_${nextId++}`, "create_tasks", { tasks }, {
    title: `Create ${tasks.length} tasks in the backlog`, lines: tasks.map((t) => t.title), destructive: false, count: tasks.length,
  });
  return { conv, action };
}

/** A pending delete_task for `taskId`. */
async function pendingDelete(taskId: string, owner: string | null = userId) {
  const conv = await store.createConversation(owner, "Tidy up");
  const action = await store.createAction(conv.id, conv.generation, `tu_${nextId++}`, "delete_task", { id: taskId }, {
    title: "Delete task: Old", lines: [`Task ${taskId} — Old`], destructive: true, count: 1,
  });
  return { conv, action };
}

/** Waits until no decision turn runs in the conversation (the Inbox answers before the reply ends). */
async function settle(conversationId: string) {
  for (let i = 0; i < 200; i++) {
    if (!(await runtime.isConversationBusy(conversationId))) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("decision turn still running");
}

const viewer = () => ({ userId });
const actionRow = (id: string) => prisma.assistantAction.findUnique({ where: { id } });
const history = async (id: string) => JSON.parse((await prisma.assistantConversation.findUnique({ where: { id } })).messages) as { role: string; content: unknown }[];

before(async () => {
  prisma = (await import("../db")).prisma;
  store = await import("../assistant-store");
  inbox = await import("../inbox-store");
  decisions = await import("../chat-action-decisions");
  runtime = await import("../assistant-runtime");
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
  userId = (await prisma.user.create({ data: { email: "owner@example.com" } })).id;
  otherId = (await prisma.user.create({ data: { email: "other@example.com" } })).id;
  await prisma.setting.create({ data: { key: "saved_repo_presets", value: JSON.stringify([{ url: API, alias: "api" }, { url: WEB, alias: "web" }]) } });
});

beforeEach(async () => {
  await prisma.inboxRead.deleteMany({});
  await prisma.assistantConversation.deleteMany({});
  await prisma.taskRepo.deleteMany({});
  await prisma.task.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("pending chat actions are Inbox items", () => {
  it("lists each one for its owner only, with summary, conversation and counts", async () => {
    const { conv, action } = await pendingCreate();
    await pendingCreate(otherId);

    const r = await inbox.listInbox({}, undefined, viewer());
    assert.ok(r.ok);
    const items = r.value.items.filter((i) => i.kind === "chat_action");
    assert.equal(items.length, 1);
    const item = items[0];
    assert.equal(item.id, `chat_action:${action.id}`);
    assert.equal(item.title, "Create 2 tasks in the backlog");
    assert.match(item.summary, /Upgrade Node 0 · Upgrade Node 1/);
    assert.equal(item.conversation?.id, conv.id);
    assert.equal(item.href, `/chat?c=${conv.id}`);
    assert.equal(item.destructive, false);
    assert.equal(item.read, false); // new items arrive unread
    assert.equal(item.workload, "coding");
    assert.deepEqual([...item.repos].sort(), ["api", "web"]);
    // In the "need you" count, its type count and the unread badge.
    assert.equal(r.value.needsYou, 1);
    assert.equal(r.value.counts.approval, 1);
    assert.equal(r.value.unread, 1);

    // Without a viewer (the agent status), chat actions are left out.
    assert.equal((await inbox.loadInboxItems()).filter((i) => i.kind === "chat_action").length, 0);
  });

  it("the shell's Inbox count and unread badge include them", async () => {
    await pendingCreate();
    const { loadShellData } = await import("../shell-store");
    const shell = await loadShellData(userId);
    assert.equal(shell.needsYouCount, 1);
    assert.equal(shell.inboxUnread, 1);
  });

  it("a destructive action's workload and repos come from the task it targets", async () => {
    const task = await prisma.task.create({ data: { title: "Old", description: "d", status: "failed", repos: { create: [{ url: API, alias: "api" }] } } });
    const { action } = await pendingDelete(task.id);
    const r = await inbox.getInboxItem(`chat_action:${action.id}`, undefined, viewer());
    assert.ok(r.ok);
    assert.equal(r.value.item.destructive, true);
    assert.equal(r.value.item.tone, "bad");
    assert.equal(r.value.item.workload, "coding");
    assert.deepEqual(r.value.item.repos, ["api"]);
    assert.deepEqual(r.value.decisions, ["approve", "reject"]);
  });
});

describe("deciding from the Inbox", () => {
  it("approve runs the action, posts the result into the conversation, updates the card and removes the item", async () => {
    const { conv, action } = await pendingCreate();
    const r = await inbox.decideInboxItem({ id: `chat_action:${action.id}`, decision: "approve" }, { userId });
    assert.ok(r.ok, !r.ok ? r.message : "");
    assert.match(r.value.message, /Approved · 2 tasks created/);
    await settle(conv.id);

    // The chat card reads the same row: executed, with the created tasks.
    const row = await actionRow(action.id);
    assert.equal(row.status, "executed");
    assert.equal(store.publicAction(row).status, "executed");
    assert.equal(await prisma.task.count(), 2);
    // The result is in the history, for the assistant's next turn.
    const h = await history(conv.id);
    assert.match(JSON.stringify(h[h.length - 1]), /The user approved action/);
    // Gone from the Inbox.
    const after = await inbox.listInbox({}, undefined, viewer());
    assert.ok(after.ok);
    assert.equal(after.value.items.some((i) => i.id === `chat_action:${action.id}`), false);
  });

  it("reject discards it: nothing runs, the card says rejected, the assistant hears it", async () => {
    const { conv, action } = await pendingCreate();
    const r = await inbox.decideInboxItem({ id: `chat_action:${action.id}`, decision: "reject" }, { userId });
    assert.ok(r.ok);
    assert.match(r.value.message, /Rejected · nothing was changed/);
    await settle(conv.id);
    assert.equal((await actionRow(action.id)).status, "rejected");
    assert.equal(await prisma.task.count(), 0);
    assert.match(JSON.stringify(await history(conv.id)), /The user rejected action/);
  });

  it("a second decision is refused", async () => {
    const { conv, action } = await pendingCreate();
    assert.ok((await inbox.decideInboxItem({ id: `chat_action:${action.id}`, decision: "reject" }, { userId })).ok);
    await settle(conv.id);
    const again = await inbox.decideInboxItem({ id: `chat_action:${action.id}`, decision: "approve" }, { userId });
    assert.equal(again.ok, false);
    assert.ok(!again.ok && again.status === 409 && again.code === "already_decided");
    assert.equal(await prisma.task.count(), 0);
  });

  it("two deciders racing (two tabs, or the chat and the Inbox): only one claims the action", async () => {
    const { conv, action } = await pendingCreate();
    const [a, b] = await Promise.all([
      decisions.prepareChatDecision({ conversationId: conv.id, actionIds: [action.id], userId }),
      decisions.prepareChatDecision({ conversationId: conv.id, actionIds: [action.id], userId }),
    ]);
    assert.equal([a, b].filter((x) => x.ok).length, 1);
    const loser = [a, b].find((x) => !x.ok);
    assert.ok(loser && !loser.ok && loser.status === 409);
    assert.equal((await actionRow(action.id)).status, "running");
  });

  it("a claim whose turn can't start is handed back, so it can still be decided", async () => {
    const { conv, action } = await pendingCreate();
    const prepared = await decisions.prepareChatDecision({ conversationId: conv.id, actionIds: [action.id], userId });
    assert.ok(prepared.ok);
    await store.releaseActions([action.id]);
    assert.equal((await actionRow(action.id)).status, "pending");
  });

  it("someone else's chat action can't be decided", async () => {
    const { action } = await pendingCreate(otherId);
    const r = await inbox.decideInboxItem({ id: `chat_action:${action.id}`, decision: "approve" }, { userId });
    assert.ok(!r.ok && r.status === 404);
    assert.equal((await actionRow(action.id)).status, "pending");
  });

  it("stale actions answer with a clear error: conversation deleted, target gone, expired", async () => {
    const gone = await pendingCreate();
    await prisma.assistantConversation.delete({ where: { id: gone.conv.id } });
    const r1 = await inbox.decideInboxItem({ id: `chat_action:${gone.action.id}`, decision: "approve" }, { userId });
    assert.ok(!r1.ok && r1.status === 404);
    assert.match(!r1.ok ? r1.message : "", /no longer exists/);

    const missing = await pendingDelete("no-such-task");
    const r2 = await inbox.decideInboxItem({ id: `chat_action:${missing.action.id}`, decision: "approve" }, { userId });
    assert.ok(!r2.ok && r2.status === 422 && r2.code === "action_failed");
    assert.match(!r2.ok ? r2.message : "", /^Failed: /);
    await settle(missing.conv.id);
    assert.equal((await actionRow(missing.action.id)).status, "failed"); // decided (it leaves the Inbox), with the error on its card

    const old = await pendingCreate();
    await prisma.assistantAction.update({ where: { id: old.action.id }, data: { createdAt: new Date(Date.now() - 8 * 86_400_000) } });
    const r3 = await inbox.decideInboxItem({ id: `chat_action:${old.action.id}`, decision: "approve" }, { userId });
    assert.ok(!r3.ok && r3.status === 409 && r3.code === "expired");

    const reply = await inbox.decideInboxItem({ id: `chat_action:${old.action.id}`, decision: "reply", feedback: "hi" }, { userId });
    assert.ok(!reply.ok && reply.status === 400);
  });
});

describe("deciding in the chat", () => {
  it("removes the Inbox item (same shared path as the card's buttons)", async () => {
    const { conv, action } = await pendingCreate();
    const prepared = await decisions.prepareChatDecision({ conversationId: conv.id, actionIds: [action.id], userId });
    assert.ok(prepared.ok);
    await decisions.runChatDecision(prepared.value, { decision: "reject", userId, origin: "https://tasks.example.com" });
    const r = await inbox.listInbox({}, undefined, viewer());
    assert.ok(r.ok);
    assert.equal(r.value.items.some((i) => i.kind === "chat_action"), false);
    // And the Inbox can't decide it afterwards.
    const late = await inbox.decideInboxItem({ id: `chat_action:${action.id}`, decision: "approve" }, { userId });
    assert.ok(!late.ok && late.status === 409);
  });

  it("Approve all decides several actions in one turn with one note per action", async () => {
    const conv = await store.createConversation(userId, "Bulk");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const a = await store.createAction(conv.id, conv.generation, `tu_all_${i}`, "create_tasks", { tasks: [{ title: `T${i}`, description: "x", repos: [API] }] }, {
        title: `Create task T${i}`, lines: [`T${i}`], destructive: false, count: 1,
      });
      ids.push(a.id);
    }
    const prepared = await decisions.prepareChatDecision({ conversationId: conv.id, actionIds: ids, userId });
    assert.ok(prepared.ok);
    assert.equal(prepared.value.claimed.length, 3);
    await decisions.runChatDecision(prepared.value, { decision: "approve", userId, origin: "https://tasks.example.com" });
    const rows = await prisma.assistantAction.findMany({ where: { id: { in: ids } } });
    assert.deepEqual(rows.map((r: { status: string }) => r.status), ["executed", "executed", "executed"]);
    assert.equal(await prisma.task.count(), 3);
    const last = (await history(conv.id)).pop()!;
    assert.equal(last.role, "user");
    assert.equal((JSON.stringify(last).match(/The user approved action/g) ?? []).length, 3);
    assert.equal(await prisma.assistantTurn.count({ where: { conversationId: conv.id } }), 1);
  });
});

describe("filters and read state", () => {
  /** A task waiting for the user: its agent asked for a tool. */
  const waitingForTool = {
    status: "awaiting_approval",
    toolRequest: JSON.stringify({ items: [{ kind: "pip", spec: "whisperx==3.3.1", name: "whisperx", reason: "Timestamps." }], status: "pending", requestedAt: "2026-12-21T11:00:00Z" }),
  };

  it("workload and repo filters narrow, combine and are validated", async () => {
    await pendingCreate(userId, [API]);
    const video = await prisma.task.create({ data: { title: "Cut the vlog", description: "d", workload: "video", ...waitingForTool } });
    const coding = await prisma.task.create({ data: { title: "Fix web", description: "d", ...waitingForTool, repos: { create: [{ url: WEB, alias: "web" }] } } });

    const byWorkload = await inbox.listInbox({ workload: "video" }, undefined, viewer());
    assert.ok(byWorkload.ok);
    assert.deepEqual(byWorkload.value.items.map((i) => i.id), [`tool_request:${video.id}`]);
    assert.equal(byWorkload.value.filtered, true);
    assert.equal(byWorkload.value.needsYou, 3); // unfiltered

    const byRepo = await inbox.listInbox({ workload: "coding", repo: "web" }, undefined, viewer());
    assert.ok(byRepo.ok);
    assert.deepEqual(byRepo.value.items.map((i) => i.id), [`tool_request:${coding.id}`]);
    const api = await inbox.listInbox({ repo: "api", type: "approval" }, undefined, viewer());
    assert.ok(api.ok);
    assert.deepEqual(api.value.items.map((i) => i.kind), ["chat_action"]);
    // Repo options (with counts) and workload options.
    const all = await inbox.listInbox({}, undefined, viewer());
    assert.ok(all.ok);
    assert.deepEqual(all.value.repos, [{ alias: "api", count: 1 }, { alias: "web", count: 1 }]);
    assert.ok(all.value.workloads.some((w) => w.id === "coding" && w.count === 2));

    const bad = await inbox.listInbox({ workload: "knitting" }, undefined, viewer());
    assert.ok(!bad.ok && bad.status === 400);
  });

  it("opening marks read (it stays), unread filter and counts, mark unread, mark all read, sync across sessions", async () => {
    const { action } = await pendingCreate();
    const tool = await prisma.task.create({ data: { title: "Fix web", description: "d", ...waitingForTool } });
    const chatId = `chat_action:${action.id}`;
    const toolId = `tool_request:${tool.id}`;

    const marked = await inbox.markInboxRead({ ids: [chatId] }, viewer());
    assert.ok(marked.ok);
    assert.deepEqual(marked.value, { updated: 1, ids: [chatId], read: true, unread: 1 });

    // Another session of the same user sees it read; it's still in the Inbox.
    const other = await inbox.listInbox({}, undefined, { userId });
    assert.ok(other.ok);
    assert.equal(other.value.items.find((i) => i.id === chatId)?.read, true);
    assert.equal(other.value.unread, 1);
    assert.equal(other.value.needsYou, 2);
    // Read state is per user.
    const someoneElse = await inbox.listInbox({}, undefined, { userId: otherId });
    assert.ok(someoneElse.ok);
    assert.equal(someoneElse.value.items.find((i) => i.id === toolId)?.read, false);

    const unreadOnly = await inbox.listInbox({ unread: "true" }, undefined, viewer());
    assert.ok(unreadOnly.ok);
    assert.deepEqual(unreadOnly.value.items.map((i) => i.id), [toolId]);

    assert.ok((await inbox.markInboxRead({ ids: [chatId], read: false }, viewer())).ok);
    assert.equal((await inbox.listInbox({ unread: true }, undefined, viewer()) as { ok: true; value: { total: number } }).value.total, 2);

    const all = await inbox.markInboxRead({ ids: [chatId, toolId, "tool_request:not-open"] }, viewer());
    assert.ok(all.ok);
    assert.equal(all.value.updated, 2);
    assert.equal(all.value.unread, 0);

    // get_inbox_item reports the flag without marking anything.
    await inbox.markInboxRead({ ids: [toolId], read: false }, viewer());
    const got = await inbox.getInboxItem(toolId, undefined, viewer());
    assert.ok(got.ok && got.value.item.read === false);
    assert.equal((await inbox.getInboxItem(toolId, undefined, viewer()) as { ok: true; value: { item: { read: boolean } } }).value.item.read, false);

    const bad = await inbox.markInboxRead({ ids: "x" }, viewer());
    assert.ok(!bad.ok && bad.status === 400);
  });

  it("an item that changes (a task asking again after another run) is unread again; deciding still removes it", async () => {
    const task = await prisma.task.create({ data: { title: "Fix web", description: "d", ...waitingForTool } });
    const id = `tool_request:${task.id}`;
    await inbox.markInboxRead({ ids: [id] }, viewer());
    const before = await inbox.listInbox({}, undefined, viewer());
    assert.ok(before.ok && before.value.items[0].read === true);
    await prisma.task.update({ where: { id: task.id }, data: { toolRequest: waitingForTool.toolRequest.replace("T11:00", "T12:00") } });
    const after = await inbox.listInbox({}, undefined, viewer());
    assert.ok(after.ok && after.value.items[0].read === false);

    const decided = await inbox.decideInboxItem({ id, decision: "reject" }, { userId, via: "test" });
    assert.ok(decided.ok);
    const gone = await inbox.listInbox({}, undefined, viewer());
    assert.ok(gone.ok && gone.value.items.length === 0);
  });
});

describe("MCP", () => {
  it("list_inbox filters by workload, repo and unread and returns read flags; get_inbox_item doesn't mark read", async () => {
    const { action } = await pendingCreate(userId, [API]);
    const ctx = { createdByUserId: userId };
    const all = await call("list_inbox", {}, ctx);
    assert.equal(all.isError, false, all.text);
    assert.equal(all.data.items[0].id, `chat_action:${action.id}`);
    assert.equal(all.data.items[0].read, false);
    assert.equal(all.data.unread, 1);
    assert.equal((await call("list_inbox", { workload: "video" }, ctx)).data.items.length, 0);
    assert.equal((await call("list_inbox", { repo: "api" }, ctx)).data.items.length, 1);
    assert.equal((await call("list_inbox", { repo: "web" }, ctx)).data.items.length, 0);
    const got = await call("get_inbox_item", { id: `chat_action:${action.id}` }, ctx);
    assert.equal(got.data.item.read, false);
    assert.equal((await call("list_inbox", { unread: true }, ctx)).data.items.length, 1);
    // Another account's token doesn't see it.
    assert.equal((await call("list_inbox", {}, { createdByUserId: otherId })).data.items.length, 0);
  });

  it("decide_inbox_item approves a chat action like its card; task runs and the assistant itself are refused", async () => {
    const { conv, action } = await pendingCreate();
    const id = `chat_action:${action.id}`;
    const fromRun = await call("decide_inbox_item", { id, decision: "approve" }, { createdByUserId: userId, callerTaskId: "some-task" });
    assert.equal(fromRun.isError, true);
    const fromChat = await call("decide_inbox_item", { id, decision: "approve" }, { createdByUserId: userId, via: "the assistant" });
    assert.equal(fromChat.isError, true);
    assert.match(fromChat.text, /can't approve its own/);
    assert.equal((await actionRow(action.id)).status, "pending");

    const ok = await call("decide_inbox_item", { id, decision: "approve" }, { createdByUserId: userId, tokenName: "laptop" });
    assert.equal(ok.isError, false, ok.text);
    await settle(conv.id);
    assert.equal((await actionRow(action.id)).status, "executed");
    const again = await call("decide_inbox_item", { id, decision: "approve" }, { createdByUserId: userId });
    assert.equal(again.isError, true);
  });
});
