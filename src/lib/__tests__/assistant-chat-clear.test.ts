// Clearing a Chat conversation from the page (src/lib/assistant-chat-clear.ts): the order
// (abort + reset the view first, then the stored queue, then the server), errors, and
// the epoch guard that keeps a reply still in flight out of the cleared chat. ChatApp
// streams a turn the way `streamTurn()` below does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvent, startTurn, type ChatEvent, type ChatState } from "../assistant-chat";
import { clearConversation, clearHistoryUrl, createChatEpoch, type ChatEpoch, type FetchLike } from "../assistant-chat-clear";
import { queueStorageKey, readStoredQueue, writeStoredQueue } from "../assistant-chat-queue";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

const EMPTY: ChatState = { messages: [], actions: [] };

function withPendingAction(): ChatState {
  let s = startTurn(EMPTY, { text: "bump deps everywhere" });
  s = applyEvent(s, { type: "tool_call", id: "tu1", name: "create_tasks", input: {} });
  s = applyEvent(s, { type: "tool_result", id: "tu1", name: "create_tasks", isError: false, result: { status: "awaiting_confirmation", actionId: "a1" } });
  return applyEvent(s, {
    type: "confirmation_required",
    action: { id: "a1", toolName: "create_tasks", status: "pending", summary: null, input: null, result: null, createdAt: "", decidedAt: null },
  } as ChatEvent);
}

test("clearHistoryUrl() is the conversation's messages endpoint", () => {
  assert.equal(clearHistoryUrl("c 1"), "/api/assistant/conversations/c%201/messages");
});

test("clearConversation() resets the view, empties the stored queue, then DELETEs on the server", async () => {
  const storage = memoryStorage();
  writeStoredQueue("c1", [{ id: "q1", text: "queued", attachments: [] }], storage);
  writeStoredQueue("c2", [{ id: "q2", text: "other conversation", attachments: [] }], storage);
  const order: string[] = [];
  let state = withPendingAction();
  const result = await clearConversation<{ messages: unknown[] }>({
    conversationId: "c1",
    storage,
    resetView: () => {
      order.push("reset");
      state = EMPTY;
    },
    fetchImpl: (async (url: string, init: RequestInit) => {
      order.push(`${init.method} ${url}`);
      assert.equal(storage.data.has(queueStorageKey("c1")), false, "the stored queue is gone before the server call");
      return new Response(JSON.stringify({ messages: [], actions: [] }), { status: 200 });
    }) as FetchLike,
  });
  assert.deepEqual(order, ["reset", "DELETE /api/assistant/conversations/c1/messages"]);
  assert.deepEqual(result, { ok: true, conversation: { messages: [], actions: [] } });
  assert.deepEqual(state, EMPTY, "messages, tool calls and the pending confirmation card are gone");
  assert.deepEqual(readStoredQueue("c1", storage), []);
  assert.equal(readStoredQueue("c2", storage).length, 1, "other conversations' queues are kept");
});

test("clearConversation() reports the server's error (the page then reloads what's stored)", async () => {
  const storage = memoryStorage();
  const refused = await clearConversation({
    conversationId: "c1",
    storage,
    resetView: () => {},
    fetchImpl: (async () => new Response(JSON.stringify({ error: "Conversation not found" }), { status: 404 })) as FetchLike,
  });
  assert.deepEqual(refused, { ok: false, error: "Conversation not found" });
  const offline = await clearConversation({
    conversationId: "c1",
    storage,
    resetView: () => {},
    fetchImpl: (async () => {
      throw new Error("Failed to fetch");
    }) as FetchLike,
  });
  assert.deepEqual(offline, { ok: false, error: "Failed to fetch" });
});

/** ChatApp's streamTurn() in miniature: events apply only while the view is the one the turn started in. */
function streamTurn(epoch: ChatEpoch, view: { conv: string | null; state: ChatState }, convId: string, signal: AbortSignal) {
  const started = epoch.current();
  const live = () => view.conv === convId && epoch.isCurrent(started);
  return {
    deliver(event: ChatEvent) {
      if (signal.aborted) return; // fetch stopped reading
      if (live()) view.state = applyEvent(view.state, event);
    },
    lateDeliver(event: ChatEvent) {
      // A chunk already read before the abort landed.
      if (live()) view.state = applyEvent(view.state, event);
    },
  };
}

test("clearing during an in-flight reply aborts it and drops anything that still arrives", async () => {
  const epoch = createChatEpoch();
  const view = { conv: "c1" as string | null, state: startTurn(EMPTY, { text: "slow question" }) };
  let controller = new AbortController();
  const turn = streamTurn(epoch, view, "c1", controller.signal);
  turn.deliver({ type: "text", text: "Partial…" });
  assert.equal(view.state.messages.length, 2);

  const storage = memoryStorage();
  const result = await clearConversation({
    conversationId: "c1",
    storage,
    resetView: () => {
      // What ChatApp's resetView() does.
      controller.abort();
      epoch.next();
      view.state = EMPTY;
    },
    fetchImpl: (async () => new Response("{}", { status: 200 })) as FetchLike,
  });
  assert.ok(result.ok);
  assert.ok(controller.signal.aborted, "the request in flight was aborted");

  // Late text, tool results and confirmation cards from the old turn never land.
  turn.deliver({ type: "text", text: "LATE" });
  turn.lateDeliver({ type: "text", text: "LATE" });
  turn.lateDeliver({ type: "tool_call", id: "tu9", name: "create_tasks", input: {} });
  turn.lateDeliver({ type: "tool_result", id: "tu9", name: "create_tasks", isError: false, result: { status: "awaiting_confirmation", actionId: "a9" } });
  assert.deepEqual(view.state, EMPTY);

  // A new turn in the same conversation streams normally.
  controller = new AbortController();
  view.state = startTurn(view.state, { text: "fresh question" });
  const next = streamTurn(epoch, view, "c1", controller.signal);
  next.deliver({ type: "text", text: "Fresh answer." });
  assert.equal(view.state.messages.length, 2);
  assert.ok(JSON.stringify(view.state).includes("Fresh answer."));
  assert.ok(!JSON.stringify(view.state).includes("LATE"));
});

test("the chat epoch moves on with every reset", () => {
  const epoch = createChatEpoch();
  const first = epoch.current();
  assert.ok(epoch.isCurrent(first));
  epoch.next();
  assert.ok(!epoch.isCurrent(first));
  assert.ok(epoch.isCurrent(epoch.current()));
});
