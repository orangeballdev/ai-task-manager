// Clearing a Chat conversation's history — the browser half, kept free of React so it's
// unit-tested without a browser (src/lib/__tests__/assistant-chat-clear.test.ts). The
// server half is DELETE /api/assistant/conversations/[id]/messages
// (clearConversationHistory() in assistant-store.ts), which also cancels a running reply.
//
// The history lives in three places, all emptied here:
// - the page's state (messages, tool calls, confirmation cards, queue, composer files):
//   the caller's `resetView`, which also aborts the request in flight;
// - localStorage: the conversation's message queue (writeStoredQueue());
// - the database: the stored Anthropic history, actions and attachments (the DELETE).
import { writeStoredQueue } from "./assistant-chat-queue";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
/** The browser's fetch (passed in: this module never reaches for globals itself). */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function clearHistoryUrl(conversationId: string): string {
  return `/api/assistant/conversations/${encodeURIComponent(conversationId)}/messages`;
}

/**
 * Tells streamed work started for an earlier view of the chat from work for the current
 * one. `next()` on every reset (switching conversation, new chat, clearing); a turn keeps
 * the epoch it started in and drops its late events, tool results and requeues once
 * `isCurrent()` says the view moved on — even when the conversation id is the same.
 */
export interface ChatEpoch {
  current(): number;
  next(): number;
  isCurrent(epoch: number): boolean;
}

export function createChatEpoch(): ChatEpoch {
  let n = 0;
  return {
    current: () => n,
    next: () => ++n,
    isCurrent: (epoch) => epoch === n,
  };
}

export type ClearResult<T> = { ok: true; conversation: T } | { ok: false; error: string };

/**
 * Clears a conversation everywhere: `resetView()` first (it aborts the reply in flight and
 * empties what's shown, so nothing late lands in the cleared chat), then the stored queue,
 * then the server. If the server refuses, the caller should reload the conversation.
 */
export async function clearConversation<T = unknown>(opts: {
  conversationId: string;
  resetView: () => void;
  fetchImpl: FetchLike;
  storage?: StorageLike | null;
}): Promise<ClearResult<T>> {
  const { conversationId } = opts;
  opts.resetView();
  if (opts.storage !== undefined) writeStoredQueue(conversationId, [], opts.storage);
  else writeStoredQueue(conversationId, []);
  try {
    const res = await opts.fetchImpl(clearHistoryUrl(conversationId), { method: "DELETE" });
    if (!res.ok) {
      let error = "Couldn't clear the conversation";
      try {
        error = ((await res.json()) as { error?: string }).error || error;
      } catch {
        // not JSON
      }
      return { ok: false, error };
    }
    return { ok: true, conversation: (await res.json()) as T };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Couldn't clear the conversation" };
  }
}
