// The Chat page's message queue (src/lib/assistant-chat-queue.ts): order, editing and
// removing, and how errors and pending confirmations hold it. The page's driver
// (ChatApp) sends the head whenever queueStatus() is "ready"; `drain()` below does the
// same against scripted turns.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvent, startTurn, type ChatAction, type ChatEvent, type ChatState } from "../assistant-chat";
import {
  awaitingConfirmation,
  editQueuedMessage,
  enqueueMessage,
  parseStoredQueue,
  pauseReason,
  queueStatus,
  queueStorageKey,
  readStoredQueue,
  removeQueuedMessage,
  requeueFirst,
  withdrawTurn,
  writeStoredQueue,
  type QueuedMessage,
} from "../assistant-chat-queue";

const msg = (id: string, text = id): QueuedMessage => ({ id, text, attachments: [] });
const EMPTY: ChatState = { messages: [], actions: [] };

const pending = (id = "act1"): ChatAction => ({
  id,
  toolName: "create_tasks",
  status: "pending",
  summary: { title: "Create 2 tasks", lines: ["A", "B"], destructive: false, count: 2 },
  input: {},
  result: null,
  createdAt: new Date(Date.now() - 60_000).toISOString(), // recent: an expired action wouldn't hold the queue
  decidedAt: null,
});

/** One complete turn: the user's message, the reply's events, done. */
function turn(state: ChatState, text: string, events: ChatEvent[] = [{ type: "text", text: `re: ${text}` }]): ChatState {
  let s = startTurn(state, { text });
  for (const e of events) s = applyEvent(s, e);
  return applyEvent(s, { type: "done", conversationId: "c", stopReason: "end_turn" });
}

/** A turn that stops to ask for approval of `action`. */
const confirmationEvents = (action: ChatAction): ChatEvent[] => [
  { type: "tool_call", id: `tu-${action.id}`, name: "create_tasks", input: {} },
  { type: "tool_result", id: `tu-${action.id}`, name: "create_tasks", isError: false, result: { status: "awaiting_confirmation", actionId: action.id } },
  { type: "confirmation_required", action },
];

/** Sends queued messages the way ChatApp does: the head, one finished turn at a time, while ready. */
function drain(state: ChatState, queue: QueuedMessage[], reply: (text: string) => ChatEvent[] = (t) => [{ type: "text", text: `re: ${t}` }]) {
  const sent: string[] = [];
  for (;;) {
    const status = queueStatus({ queue, busy: false, paused: null, state });
    if (status.kind !== "ready") return { state, queue, sent, status };
    queue = removeQueuedMessage(queue, status.next.id);
    // While the reply runs the queue is busy: nothing else goes out.
    assert.equal(queueStatus({ queue: [...queue, msg("probe")], busy: true, paused: null, state }).kind, "busy");
    sent.push(status.next.text);
    state = turn(state, status.next.text, reply(status.next.text));
  }
}

test("queued messages go out in order, each after the previous reply finished", () => {
  let queue: QueuedMessage[] = [];
  queue = enqueueMessage(queue, msg("1", "first"));
  queue = enqueueMessage(queue, msg("2", "second"));
  queue = enqueueMessage(queue, msg("3", "third"));
  // While the current turn streams, nothing is sent.
  const streaming = startTurn(EMPTY, { text: "current" });
  assert.deepEqual(queueStatus({ queue, busy: true, paused: null, state: streaming }), { kind: "busy" });

  const done = applyEvent(streaming, { type: "done", conversationId: "c", stopReason: "end_turn" });
  const result = drain(done, queue);
  assert.deepEqual(result.sent, ["first", "second", "third"]);
  assert.equal(result.status.kind, "empty");
  // The transcript has them in that order, each with its own reply.
  const users = result.state.messages.filter((m) => m.role === "user").map((m) => m.text);
  assert.deepEqual(users, ["current", "first", "second", "third"]);
  assert.equal(result.state.messages.length, 8);
});

test("enqueue never duplicates a message", () => {
  const q = enqueueMessage(enqueueMessage([], msg("1")), msg("1"));
  assert.equal(q.length, 1);
});

test("editing a queued message changes its text in place; emptied, it's removed", () => {
  const queue = [msg("1", "first"), msg("2", "second"), msg("3", "third")];
  const edited = editQueuedMessage(queue, "2", "  second, but better  ");
  assert.deepEqual(edited.map((m) => m.text), ["first", "second, but better", "third"]);
  assert.deepEqual(queue.map((m) => m.text), ["first", "second", "third"]); // not mutated
  assert.deepEqual(editQueuedMessage(queue, "2", "   ").map((m) => m.id), ["1", "3"]);
  // A message with a file stays with empty text: the file alone is a message.
  const withFile: QueuedMessage = { id: "f", text: "see file", attachments: [{ id: "att1", name: "a.md", mimeType: "text/plain" }] };
  assert.deepEqual(editQueuedMessage([withFile], "f", ""), [{ ...withFile, text: "" }]);
  // Unknown id: unchanged.
  assert.deepEqual(editQueuedMessage(queue, "nope", "x"), queue);
});

test("removing a queued message keeps the rest in order, and the edit is what gets sent", () => {
  let queue = [msg("1", "first"), msg("2", "second"), msg("3", "third")];
  queue = removeQueuedMessage(queue, "2");
  queue = editQueuedMessage(queue, "3", "third (edited)");
  const result = drain(turn(EMPTY, "current"), queue);
  assert.deepEqual(result.sent, ["first", "third (edited)"]);
});

test("an error pauses the queue without losing anything; resume continues in order", () => {
  const queue = [msg("1", "first"), msg("2", "second")];
  let state = startTurn(EMPTY, { text: "current" });
  state = applyEvent(state, { type: "error", message: "Overloaded" });
  const reason = pauseReason({ failed: true, aborted: false, error: "Overloaded" });
  assert.equal(reason, "The last reply failed: Overloaded");
  assert.deepEqual(queueStatus({ queue, busy: false, paused: reason, state }), { kind: "paused", reason });
  // Resume (pause cleared): everything still there, in order.
  assert.deepEqual(drain(state, queue).sent, ["first", "second"]);
});

test("stopping a reply pauses the queue too; a clean turn doesn't", () => {
  assert.match(pauseReason({ failed: false, aborted: true })!, /stopped/);
  assert.equal(pauseReason({ failed: false, aborted: false }), null);
  assert.match(pauseReason({ failed: true, aborted: false })!, /failed/);
});

test("a queued message the server refuses goes back to the front, once, and its optimistic turn is withdrawn", () => {
  const queue = [msg("2", "second"), msg("3", "third")];
  const head = msg("1", "first");
  const back = requeueFirst(queue, head);
  assert.deepEqual(back.map((m) => m.id), ["1", "2", "3"]);
  assert.deepEqual(requeueFirst(back, head).map((m) => m.id), ["1", "2", "3"]); // never twice
  assert.match(pauseReason({ failed: true, aborted: false, refused: true, error: "The assistant is still answering in this conversation." })!, /^Couldn't send your queued message: The assistant is still answering/);

  const before = turn(EMPTY, "current");
  let s = startTurn(before, { text: "first" });
  s = applyEvent(s, { type: "error", message: "No provider" });
  assert.deepEqual(withdrawTurn(s), before);
  assert.deepEqual(withdrawTurn(EMPTY), EMPTY);
});

test("a reply waiting for Approve / Reject holds the queue until the decision", () => {
  const action = pending();
  const queue = [msg("1", "first"), msg("2", "second")];
  const state = turn(EMPTY, "rename everywhere", confirmationEvents(action));
  assert.equal(awaitingConfirmation(state)?.id, "act1");
  const held = queueStatus({ queue, busy: false, paused: null, state });
  assert.equal(held.kind, "confirmation");
  assert.equal(drain(state, queue).sent.length, 0);

  // Approved: the decision turn runs (busy), then the queue continues in order.
  let decided = startTurn({ ...state, actions: [{ ...action, status: "running" }] }, { system: "Approved: Create 2 tasks" });
  assert.equal(queueStatus({ queue, busy: true, paused: null, state: decided }).kind, "busy");
  decided = applyEvent(decided, { type: "action_result", action: { ...action, status: "executed" } });
  decided = applyEvent(decided, { type: "text", text: "Done." });
  decided = applyEvent(decided, { type: "done", conversationId: "c", stopReason: "end_turn" });
  assert.equal(awaitingConfirmation(decided), null);
  assert.deepEqual(drain(decided, queue).sent, ["first", "second"]);
});

test("rejecting also releases the queue", () => {
  const action = pending();
  const state = turn(EMPTY, "delete them", confirmationEvents(action));
  const rejected = { ...state, actions: [{ ...action, status: "rejected" as const }] };
  assert.deepEqual(drain(rejected, [msg("1", "next")]).sent, ["next"]);
});

test("'Send anyway' sends past the pending action: the queued message becomes the next turn", () => {
  const action = pending();
  const state = turn(EMPTY, "rename everywhere", confirmationEvents(action));
  const queue = [msg("1", "only for api, please")];
  const status = queueStatus({ queue, busy: false, paused: null, state, ignoredActions: new Set(["act1"]) });
  assert.equal(status.kind, "ready");
  // The card is still pending for later; only the hold is lifted.
  assert.equal(awaitingConfirmation(state)?.id, "act1");
});

test("an old pending card the conversation moved past doesn't hold the queue", () => {
  let state = turn(EMPTY, "rename everywhere", confirmationEvents(pending()));
  state = turn(state, "never mind, what failed today?");
  assert.equal(awaitingConfirmation(state), null);
  assert.deepEqual(drain(state, [msg("1", "next")]).sent, ["next"]);
});

test("the queue is stored per conversation and parsed defensively", () => {
  const data = new Map<string, string>();
  const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
  const queue: QueuedMessage[] = [msg("1", "first"), { id: "2", text: "", attachments: [{ id: "att1", name: "plan.md", mimeType: "text/plain", size: 10 }] }];
  writeStoredQueue("conv1", queue, store);
  assert.ok(data.has(queueStorageKey("conv1")));
  assert.deepEqual(readStoredQueue("conv1", store), queue);
  assert.deepEqual(readStoredQueue("conv2", store), []);
  // Emptied (sent, removed, or the conversation deleted): the key goes.
  writeStoredQueue("conv1", [], store);
  assert.equal(data.size, 0);

  assert.deepEqual(parseStoredQueue(null), []);
  assert.deepEqual(parseStoredQueue("not json"), []);
  assert.deepEqual(parseStoredQueue('{"id":"x"}'), []);
  assert.deepEqual(
    parseStoredQueue(JSON.stringify([{ id: "a", text: "ok" }, { id: 1, text: "bad id" }, { id: "b", text: "  " }, { id: "a", text: "dup" }, { id: "c", text: "x", attachments: [{ id: 5 }] }])),
    [msg("a", "ok"), msg("c", "x")],
  );
  // A storage that throws (private mode) is ignored.
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
  assert.deepEqual(readStoredQueue("conv1", broken), []);
  assert.doesNotThrow(() => writeStoredQueue("conv1", queue, broken));
});
