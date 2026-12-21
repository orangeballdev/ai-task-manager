// The Chat page's message queue — pure, so it's unit-tested without a browser
// (src/lib/__tests__/assistant-chat-queue.test.ts). While the assistant is busy with a
// turn, messages the user sends wait here (shown greyed out with a "Queued" tag, editable
// and removable). ChatApp sends the head of the queue whenever queueStatus() is "ready",
// one at a time: the next one only after the previous reply has finished.
//
// - Confirmation: while the latest reply waits for Approve / Reject, the queue is held
//   (a queued "do it for api only" shouldn't race the decision). Deciding resumes it, and
//   "Send anyway" lets the user treat the queued message as the next turn instead.
// - Errors: a turn that errors, is stopped or is refused pauses the queue; nothing is
//   dropped. A message the server refused before storing it goes back to the front.
//   Resume (or sending another message) continues.
// - The queue is per conversation and kept in localStorage, like the history it belongs to.
import { isActionExpired } from "./assistant-approvals";
import type { ChatAction, ChatAttachment, ChatState } from "./assistant-chat";

/** A message waiting to be sent. Its files are already uploaded (unsent) to the conversation. */
export interface QueuedMessage {
  id: string;
  text: string;
  attachments: ChatAttachment[];
}

/** Why the queue isn't sending, or "ready" to send its head now. */
export type QueueStatus =
  | { kind: "empty" }
  | { kind: "busy" }
  | { kind: "confirmation"; action: ChatAction }
  | { kind: "paused"; reason: string }
  | { kind: "ready"; next: QueuedMessage };

export function enqueueMessage(queue: QueuedMessage[], message: QueuedMessage): QueuedMessage[] {
  if (queue.some((m) => m.id === message.id)) return queue;
  return [...queue, message];
}

/** New text for a queued message. Emptied (and no files), it's removed. */
export function editQueuedMessage(queue: QueuedMessage[], id: string, text: string): QueuedMessage[] {
  const trimmed = text.trim();
  return queue.flatMap((m) => {
    if (m.id !== id) return [m];
    if (!trimmed && !m.attachments.length) return [];
    return [{ ...m, text: trimmed }];
  });
}

export function removeQueuedMessage(queue: QueuedMessage[], id: string): QueuedMessage[] {
  return queue.filter((m) => m.id !== id);
}

/** Puts a message that couldn't be sent back at the front (never twice). */
export function requeueFirst(queue: QueuedMessage[], message: QueuedMessage): QueuedMessage[] {
  return [message, ...queue.filter((m) => m.id !== message.id)];
}

/**
 * The pending action the latest reply is waiting on, if any. Only the latest assistant
 * turn counts: an old card the user ignored and talked past doesn't hold the queue.
 * `ignored` are actions the user chose to send past ("Send anyway").
 */
export function awaitingConfirmation(state: ChatState, ignored: ReadonlySet<string> = new Set()): ChatAction | null {
  const last = [...state.messages].reverse().find((m) => m.role === "assistant");
  if (!last) return null;
  for (const part of last.parts) {
    const id = part.type === "tool" ? part.call.result?.awaitingActionId : undefined;
    if (!id || ignored.has(id)) continue;
    const action = state.actions.find((a) => a.id === id);
    if (action?.status === "pending" && !isActionExpired(action)) return action;
  }
  return null;
}

export function queueStatus(opts: {
  queue: QueuedMessage[];
  busy: boolean;
  paused: string | null;
  state: ChatState;
  ignoredActions?: ReadonlySet<string>;
}): QueueStatus {
  const { queue, busy, paused, state } = opts;
  if (!queue.length) return { kind: "empty" };
  if (busy) return { kind: "busy" };
  if (paused) return { kind: "paused", reason: paused };
  const action = awaitingConfirmation(state, opts.ignoredActions);
  if (action) return { kind: "confirmation", action };
  return { kind: "ready", next: queue[0] };
}

/**
 * Why the queue paused after a turn, or null when the turn went through. `refused` is a
 * request the server turned down before storing anything (the message goes back in the queue).
 */
export function pauseReason(outcome: { failed: boolean; aborted: boolean; refused?: boolean; error?: string }): string | null {
  if (outcome.refused) return `Couldn't send your queued message: ${outcome.error || "the request was refused"}`;
  if (outcome.aborted) return "You stopped the last reply, so the queue is paused.";
  if (outcome.failed) return outcome.error ? `The last reply failed: ${outcome.error}` : "The last reply failed, so the queue is paused.";
  return null;
}

/**
 * Takes back the latest user message and the reply started for it — for a queued message
 * the server refused, which goes back into the queue instead of showing twice.
 */
export function withdrawTurn(state: ChatState): ChatState {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    if (state.messages[i].role === "user") return { ...state, messages: state.messages.slice(0, i) };
  }
  return state;
}

// ---- persistence (localStorage, per conversation) ----

const STORAGE_PREFIX = "ctm.chat.queue.";
const MAX_STORED = 50;

export function queueStorageKey(conversationId: string): string {
  return `${STORAGE_PREFIX}${conversationId}`;
}

/** The stored queue, or [] for anything missing or malformed. */
export function parseStoredQueue(raw: string | null | undefined): QueuedMessage[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: QueuedMessage[] = [];
  for (const item of data.slice(0, MAX_STORED)) {
    if (!item || typeof item !== "object") continue;
    const { id, text, attachments } = item as Record<string, unknown>;
    if (typeof id !== "string" || typeof text !== "string") continue;
    const files = (Array.isArray(attachments) ? attachments : []).filter(
      (a): a is ChatAttachment =>
        !!a && typeof a === "object" && typeof (a as ChatAttachment).id === "string" && typeof (a as ChatAttachment).name === "string" && typeof (a as ChatAttachment).mimeType === "string",
    );
    if (!text.trim() && !files.length) continue;
    if (out.some((m) => m.id === id)) continue;
    out.push({ id, text, attachments: files });
  }
  return out;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readStoredQueue(conversationId: string, store: StorageLike | null = storage()): QueuedMessage[] {
  try {
    return parseStoredQueue(store?.getItem(queueStorageKey(conversationId)));
  } catch {
    return [];
  }
}

export function writeStoredQueue(conversationId: string, queue: QueuedMessage[], store: StorageLike | null = storage()): void {
  try {
    if (queue.length) store?.setItem(queueStorageKey(conversationId), JSON.stringify(queue));
    else store?.removeItem(queueStorageKey(conversationId));
  } catch {
    // Private mode / quota: the queue still works while the page is open.
  }
}
