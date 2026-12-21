// The chat page's pure state (src/lib/assistant-chat.ts) and the display transcript it's
// built from (transcriptForDisplay / toolResultView in src/lib/assistant.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { transcriptForDisplay, toolResultView, tasksInResult } from "../assistant";
import { attachmentMarker } from "../assistant-attachments";
import {
  applyEvent,
  chatEffortLevels,
  chatMessageBody,
  chatModelChoice,
  fitChatEffort,
  describeSystemNote,
  finishTurn,
  groupConversations,
  markRetryable,
  messagesFromTranscript,
  nextTurnCursor,
  parseSseBuffer,
  readEventStream,
  reconnectDelay,
  resumeTurn,
  startTurn,
  toolCallLabel,
  turnCursor,
  turnEventsUrl,
  withTurnError,
  type ChatAction,
  type ChatEvent,
  type ChatState,
} from "../assistant-chat";

const action = (over: Partial<ChatAction> = {}): ChatAction => ({
  id: "act1",
  toolName: "create_tasks",
  status: "pending",
  summary: { title: "Create 2 tasks in the backlog", lines: ["A — api", "B — web"], destructive: false, count: 2 },
  input: {},
  result: null,
  createdAt: "2026-12-18T10:00:00.000Z",
  decidedAt: null,
  ...over,
});

test("toolResultView: created tasks, bulk results, errors and pending confirmations", () => {
  assert.deepEqual(toolResultView("create_tasks", { created: 1, failed: 0, results: [{ index: 0, ok: true, task: { id: "t1", title: "Fix", status: "pending" } }] }, false), {
    isError: false,
    tasks: [{ id: "t1", title: "Fix", status: "pending" }],
  });
  assert.deepEqual(
    toolResultView("create_tasks", JSON.stringify({ created: 1, failed: 1, results: [{ index: 0, ok: true, task: { id: "t1", title: "A" } }, { index: 1, ok: false, error: "bad" }] }), false),
    { isError: false, tasks: [{ id: "t1", title: "A" }], failed: 1 },
  );
  assert.deepEqual(toolResultView("start_task", { started: true, task: { id: "t9", title: "Run me" } }, false).tasks, [{ id: "t9", title: "Run me" }]);
  // Read tools don't produce task links (list_tasks would flood the chat).
  assert.deepEqual(toolResultView("get_task", { task: { id: "t1", title: "x" } }, false).tasks, []);
  assert.deepEqual(toolResultView("create_tasks", { error: "Nothing was created", problems: ["Task 1: bad workload"] }, true), {
    isError: true,
    error: "Nothing was created\nTask 1: bad workload",
    tasks: [],
  });
  assert.equal(toolResultView("cancel_task", { status: "awaiting_confirmation", actionId: "act7" }, false).awaitingActionId, "act7");
  // A truncated stored result isn't JSON: keep just the flag.
  assert.deepEqual(toolResultView("list_tasks", '{"tasks":[… [truncated', false), { isError: false, tasks: [] });
  assert.deepEqual(tasksInResult(null), []);
});

test("transcriptForDisplay pulls out attachments and attaches tool results to their calls", () => {
  const marker = attachmentMarker({ id: "att1", name: "plan.md", mimeType: "text/plain", size: 10 });
  const h: Anthropic.MessageParam[] = [
    { role: "user", content: [{ type: "text", text: marker }, { type: "text", text: "Make tasks from this plan" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "create_tasks", input: { tasks: [] } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: JSON.stringify({ created: 1, failed: 0, results: [{ index: 0, ok: true, task: { id: "t1", title: "Step 1" } }] }) }] },
    { role: "assistant", content: [{ type: "text", text: "Created **Step 1**." }] },
    { role: "user", content: [{ type: "text", text: marker }] },
  ];
  const t = transcriptForDisplay(h);
  assert.deepEqual(t[0], { role: "user", text: "Make tasks from this plan", attachments: [{ id: "att1", name: "plan.md", mimeType: "text/plain" }] });
  assert.deepEqual(t[1].toolCalls?.[0].result, { isError: false, tasks: [{ id: "t1", title: "Step 1" }] });
  // A message with only a file still shows (with empty text).
  assert.deepEqual(t[3], { role: "user", text: "", attachments: [{ id: "att1", name: "plan.md", mimeType: "text/plain" }] });
});

test("messagesFromTranscript merges an assistant turn's model calls and labels decision notes", () => {
  const msgs = messagesFromTranscript([
    { role: "user", text: "do it" },
    { role: "assistant", text: "Looking.", toolCalls: [{ id: "tu1", name: "list_repositories", input: {}, result: { isError: false, tasks: [] } }] },
    { role: "assistant", text: "Prepared.", toolCalls: [{ id: "tu2", name: "create_tasks", input: {}, result: { isError: false, tasks: [], awaitingActionId: "act1" } }] },
    { role: "user", text: '[The user approved action act1 ("Create 2 tasks in the backlog"). It was executed; result:]\n{}', system: true },
    { role: "assistant", text: "Done." },
  ]);
  assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "system", "assistant"]);
  assert.deepEqual(msgs[1].parts.map((p) => (p.type === "text" ? p.text : p.call.id)), ["Looking.", "tu1", "Prepared.", "tu2"]);
  assert.equal(msgs[2].text, "Approved: Create 2 tasks in the backlog");
  assert.equal(describeSystemNote('[The user rejected action a ("Cancel a task"). Nothing was changed.]'), "Rejected: Cancel a task");
  assert.equal(describeSystemNote("hello"), null);
});

test("applyEvent streams text, tool calls, results and confirmations into the turn", () => {
  let s: ChatState = { messages: [], actions: [] };
  s = startTurn(s, { text: "rename everywhere", attachments: [{ id: "a1", name: "x.txt", mimeType: "text/plain" }] });
  assert.equal(s.messages.length, 2);
  assert.equal(s.messages[1].streaming, true);
  const events: ChatEvent[] = [
    { type: "text", text: "Let me " },
    { type: "text", text: "check." },
    { type: "tool_call", id: "tu1", name: "create_tasks", input: { template: {} } },
    { type: "tool_result", id: "tu1", name: "create_tasks", isError: false, result: { status: "awaiting_confirmation", actionId: "act1" } },
    { type: "confirmation_required", action: action() },
    { type: "text", text: "Waiting for approval." },
    { type: "done", conversationId: "c1", stopReason: "end_turn" },
  ];
  for (const e of events) s = applyEvent(s, e);
  const turn = s.messages[1];
  assert.equal(turn.streaming, false);
  assert.deepEqual(turn.parts.map((p) => p.type), ["text", "tool", "text"]);
  assert.equal((turn.parts[0] as { text: string }).text, "Let me check.");
  const call = (turn.parts[1] as { call: { status: string; result?: { awaitingActionId?: string } } }).call;
  assert.equal(call.status, "done");
  assert.equal(call.result?.awaitingActionId, "act1");
  assert.equal(s.actions.length, 1);

  // The decision's result replaces the action.
  s = applyEvent(s, { type: "action_result", action: action({ status: "executed", result: { created: 2, failed: 0, results: [] } }) });
  assert.equal(s.actions.length, 1);
  assert.equal(s.actions[0].status, "executed");
});

test("applyEvent: tool errors and turn errors", () => {
  let s: ChatState = startTurn({ messages: [], actions: [] }, { text: "go" });
  s = applyEvent(s, { type: "tool_call", id: "tu1", name: "start_task", input: { id: "x" } });
  s = applyEvent(s, { type: "tool_result", id: "tu1", name: "start_task", isError: true, result: { error: "No task found" } });
  const call = (s.messages[1].parts[0] as { call: { status: string; result?: { error?: string } } }).call;
  assert.equal(call.status, "error");
  assert.equal(call.result?.error, "No task found");
  s = applyEvent(s, { type: "error", message: "The assistant needs an Anthropic API connection" });
  assert.equal(s.messages[1].streaming, false);
  assert.match(s.messages[1].error ?? "", /Anthropic API connection/);
});

test("finishTurn settles a turn whose stream ended without done", () => {
  let s: ChatState = startTurn({ messages: [], actions: [] }, { system: "Approved: Create 2 tasks" });
  assert.equal(s.messages[0].role, "system");
  s = applyEvent(s, { type: "tool_call", id: "tu1", name: "list_tasks", input: {} });
  s = finishTurn(s);
  assert.equal(s.messages[1].streaming, false);
  assert.equal((s.messages[1].parts[0] as { call: { status: string } }).call.status, "done");
  // Already finished: unchanged.
  assert.equal(finishTurn(s), s);
});

test("parseSseBuffer splits complete events and keeps the remainder", () => {
  const { events, rest } = parseSseBuffer('data: {"type":"text","text":"a"}\n\n: keep-alive\n\ndata: {bad json}\n\ndata: {"type":"te');
  assert.deepEqual(events, [{ type: "text", text: "a" }]);
  assert.equal(rest, 'data: {"type":"te');
  const crlf = parseSseBuffer('data: {"type":"done","conversationId":"c","stopReason":null}\r\n\r\n');
  assert.equal(crlf.events[0].type, "done");
});

test("readEventStream decodes events split across chunks", async () => {
  const enc = new TextEncoder();
  const chunks = ['data: {"type":"text","te', 'xt":"hé"}\n\ndata: {"type":"done","conversationId":"c","stopReason":"end_turn"}', "\n\n"];
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  const seen: ChatEvent[] = [];
  await readEventStream(body, (e) => seen.push(e));
  assert.deepEqual(seen.map((e) => e.type), ["text", "done"]);
  assert.equal((seen[0] as { text: string }).text, "hé");
});

test("groupConversations buckets by recency, newest first", () => {
  const now = new Date("2026-12-18T15:00:00");
  const at = (d: string) => ({ id: d, updatedAt: new Date(d).toISOString() });
  const groups = groupConversations(
    [at("2026-12-18T09:00:00"), at("2026-12-17T20:00:00"), at("2026-12-14T10:00:00"), at("2026-12-01T10:00:00"), at("2025-01-01T10:00:00"), at("2026-12-18T14:00:00")],
    now,
  );
  assert.deepEqual(groups.map((g) => [g.label, g.items.map((i) => i.id)]), [
    ["Today", ["2026-12-18T14:00:00", "2026-12-18T09:00:00"]],
    ["Yesterday", ["2026-12-17T20:00:00"]],
    ["Previous 7 days", ["2026-12-14T10:00:00"]],
    ["Previous 30 days", ["2026-12-01T10:00:00"]],
    ["Older", ["2025-01-01T10:00:00"]],
  ]);
});

test("toolCallLabel reads naturally for each state", () => {
  assert.equal(toolCallLabel({ name: "list_tasks", status: "running" }), "Searching tasks…");
  assert.equal(toolCallLabel({ name: "list_tasks", status: "done" }), "Searched tasks");
  assert.equal(toolCallLabel({ name: "start_task", status: "error" }), "Starting a task failed");
  assert.equal(toolCallLabel({ name: "create_tasks", status: "done", result: { isError: false, tasks: [], awaitingActionId: "a" } }), "Prepared tasks for your approval");
  assert.equal(toolCallLabel({ name: "create_tasks", status: "done", result: { isError: false, tasks: [{ id: "t", title: "x" }] } }), "Created 1 task");
  assert.equal(toolCallLabel({ name: "mystery", status: "done" }), "Ran mystery");
});

test("chatEffortLevels: per provider type and model", () => {
  assert.deepEqual(chatEffortLevels("api", "claude-opus-5-5"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(chatEffortLevels("cli", null), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(chatEffortLevels("claude-pki", ""), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(chatEffortLevels("codex-cli", "gpt-5.6-sol"), ["low", "medium", "high"]);
  assert.deepEqual(chatEffortLevels("openai", "gpt-4.1"), []);
  assert.deepEqual(chatEffortLevels("api", "claude-haiku-4-5"), []);
});

test("fitChatEffort: keeps a level still offered, else steps down", () => {
  const codex = chatEffortLevels("codex-cli", null);
  assert.equal(fitChatEffort("high", codex), "high");
  assert.equal(fitChatEffort("max", codex), "high");
  assert.equal(fitChatEffort("xhigh", codex), "high");
  assert.equal(fitChatEffort(null, codex), "medium");
  assert.equal(fitChatEffort("bogus", chatEffortLevels("api", null)), "medium");
  assert.equal(fitChatEffort("low", ["medium", "high"]), "medium");
  assert.equal(fitChatEffort("high", []), null);
});

test("chatModelChoice: default aliases mean the connection's own model", () => {
  assert.equal(chatModelChoice(null), "");
  assert.equal(chatModelChoice("default"), "");
  assert.equal(chatModelChoice("Auto"), "");
  assert.equal(chatModelChoice("claude-opus-5-5"), "claude-opus-5-5");
});

test("chatMessageBody: the composer's picks go with every message; no effort when none is on offer", () => {
  assert.deepEqual(chatMessageBody("Hi", ["a1"], { providerId: "p1", model: "claude-sonnet-5-5", effort: "high" }), {
    content: "Hi",
    attachmentIds: ["a1"],
    providerId: "p1",
    model: "claude-sonnet-5-5",
    effort: "high",
  });
  // "" = automatic provider / the connection's own model (sent, so the server doesn't fall back to the last one used).
  assert.deepEqual(chatMessageBody("Hi", [], { providerId: "", model: "", effort: null }), { content: "Hi", attachmentIds: [], providerId: "", model: "" });
});

// ---------------------------------------------------------------------------
// Reattaching to a reply that runs on the server (src/lib/assistant-turns.ts)
// ---------------------------------------------------------------------------

test("reattaching mid-turn: the saved history plus the events after its checkpoint show the reply once", () => {
  // Stored so far: the question, and a first round of tool calls (saved at seq 3).
  const saved = messagesFromTranscript(
    transcriptForDisplay([
      { role: "user", content: "What failed today?" },
      { role: "assistant", content: [{ type: "text", text: "Let me look." }, { type: "tool_use", id: "tu1", name: "list_tasks", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: JSON.stringify({ tasks: [] }) }] },
    ] as Anthropic.MessageParam[]),
  );
  let state: ChatState = resumeTurn({ messages: saved, actions: [] });
  assert.equal(state.messages.at(-1)!.streaming, true);
  let cursor = turnCursor("turn1", 3);
  const stream: ChatEvent[] = [
    { type: "attached", turnId: "turn1" },
    // A resumed stream may overlap what's already shown: skipped.
    { type: "text", text: "Let me look.", seq: 1, turnId: "turn1" },
    { type: "text", text: "Nothing failed", seq: 4, turnId: "turn1" },
    { type: "text", text: " today.", seq: 5, turnId: "turn1" },
    { type: "text", text: " today.", seq: 5, turnId: "turn1" }, // the same event again after a reconnect
    { type: "done", conversationId: "c", stopReason: "end_turn", seq: 6, turnId: "turn1" },
    { type: "turn_end", turnId: "turn1", status: "completed", error: null },
  ];
  for (const event of stream) {
    const step = nextTurnCursor(cursor, event);
    cursor = step.cursor;
    if (step.apply) state = applyEvent(state, event);
  }
  assert.equal(cursor.seq, 6);
  assert.deepEqual(cursor.end, { status: "completed", error: null });
  assert.equal(state.messages.length, 2);
  const reply = state.messages[1];
  assert.equal(reply.streaming, false);
  assert.deepEqual(
    reply.parts.map((p) => (p.type === "text" ? p.text : p.call.name)),
    ["Let me look.", "list_tasks", "Nothing failed today."],
  );
});

test("nextTurnCursor learns the turn id from `attached` and applies events without a seq (older servers)", () => {
  let step = nextTurnCursor(turnCursor(), { type: "attached", turnId: "t9" });
  assert.equal(step.apply, false);
  assert.equal(step.cursor.turnId, "t9");
  step = nextTurnCursor(step.cursor, { type: "text", text: "hi" });
  assert.equal(step.apply, true);
  assert.equal(step.cursor.seq, 0);
});

test("resumeTurn adds a streaming reply after the user's message, and clears an old error on the last reply", () => {
  const afterUser = resumeTurn({ messages: [{ key: "u", role: "user", text: "hi", parts: [] }], actions: [] });
  assert.equal(afterUser.messages.length, 2);
  assert.equal(afterUser.messages[1].streaming, true);
  const retried = resumeTurn({ messages: [{ key: "a", role: "assistant", text: "", parts: [], error: "Interrupted", retryable: true }], actions: [] });
  assert.equal(retried.messages[0].streaming, true);
  assert.equal(retried.messages[0].error, undefined);
  assert.equal(retried.messages[0].retryable, undefined);
});

test("withTurnError shows an interrupted or failed last reply with Retry; finished ones are left alone", () => {
  const base: ChatState = { messages: [{ key: "u", role: "user", text: "hi", parts: [] }], actions: [] };
  const interrupted = withTurnError(base, { status: "interrupted", error: "It was interrupted." });
  assert.equal(interrupted.messages.length, 2);
  assert.equal(interrupted.messages[1].error, "It was interrupted.");
  assert.equal(interrupted.messages[1].retryable, true);
  const onReply = withTurnError({ messages: [...base.messages, { key: "a", role: "assistant", text: "", parts: [{ type: "text", text: "Half" }] }], actions: [] }, { status: "failed", error: null });
  assert.equal(onReply.messages.length, 2);
  assert.equal(onReply.messages[1].error, "The assistant failed.");
  assert.equal(withTurnError(base, { status: "completed", error: null }), base);
  assert.equal(withTurnError(base, { status: "cancelled", error: null }), base);
  assert.equal(withTurnError(base, null), base);
  // A live turn's error becomes retryable too.
  const live = markRetryable(applyEvent(startTurn(EMPTY_STATE, { text: "go" }), { type: "error", message: "Boom" }));
  assert.equal(live.messages.at(-1)!.retryable, true);
});

const EMPTY_STATE: ChatState = { messages: [], actions: [] };

test("a turn's note line (Approved: …) goes before the reply it leads to", () => {
  const prior: ChatState = { messages: [{ key: "a", role: "assistant", text: "", parts: [{ type: "text", text: "Approve?" }] }], actions: [] };
  let state = applyEvent(prior, { type: "note", text: "Approved: Create 3 tasks" });
  assert.deepEqual(state.messages.map((m) => [m.role, m.streaming ?? false]), [["assistant", false], ["system", false], ["assistant", true]]);
  state = applyEvent(state, { type: "text", text: "Created them." });
  assert.equal(state.messages[1].text, "Approved: Create 3 tasks");
  assert.deepEqual(state.messages[2].parts, [{ type: "text", text: "Created them." }]);
  // Retrying: the reply already streaming (empty) gets the note before it, not a second reply.
  const retrying = applyEvent(resumeTurn({ messages: [{ key: "u", role: "user", text: "hi", parts: [] }], actions: [] }), { type: "note", text: "Retried the interrupted reply" });
  assert.deepEqual(retrying.messages.map((m) => m.role), ["user", "system", "assistant"]);
  assert.equal(describeSystemNote("[The user asked to retry: the previous reply was interrupted before it finished. Continue from where it stopped.]"), "Retried the interrupted reply");
});

test("resuming a dropped stream: the URL carries the last seq, and retries back off to every 5s", () => {
  assert.equal(turnEventsUrl("c 1", "t1", 12), "/api/assistant/conversations/c%201/turns/t1/events?after=12");
  assert.deepEqual([0, 1, 2, 3, 4, 10].map(reconnectDelay), [500, 1000, 2000, 4000, 5000, 5000]);
});
