"use client";
// The Chat page (/chat): a Claude-style chat with the platform assistant
// (/api/assistant, src/lib/assistant.ts). Conversation list on the left; the selected
// conversation streams in the middle, with tool activity, created-task links and
// Approve / Reject cards for bulk or destructive actions; files can be attached to a
// message. State transitions are the pure helpers in src/lib/assistant-chat.ts.
// Messages sent while a reply is still running wait in a queue (src/lib/assistant-chat-queue.ts)
// and go out one by one as each reply finishes. "Clear history" empties the conversation
// (src/lib/assistant-chat-clear.ts): resetView() + the stored queue + the server.
// Actions still waiting for Approve / Reject get a sticky bar above the input
// (PendingApprovalsBar, derived from the stored actions by src/lib/assistant-approvals.ts).
// Replies run on the server whatever this page does (src/lib/assistant-turns.ts): leaving,
// reloading or switching conversations only stops following one, Stop asks the server to
// end it, and opening a conversation whose reply is still running reattaches to it.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { assistantMessageFor, homeModelChoice, homePromptFromParams, SHELL_REFRESH_EVENT } from "@/lib/shell";
import { approvalCardDomId, JUMP_HIGHLIGHT_MS, pendingApprovals, pendingBanner, pendingSendHint } from "@/lib/assistant-approvals";
import { getWorkloadPlugin } from "@/plugins/registry";
import Link from "next/link";
import { Eraser, Menu, SquarePen } from "lucide-react";
import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm-dialog";
import { checkAttachment, unsupportedAttachmentsMessage, type AttachmentKind } from "@/lib/assistant-attachments";
import type { DisplayMessage } from "@/lib/assistant";
import {
  applyEvent,
  chatMessageBody,
  chatModelChoice,
  DEFAULT_CHAT_EFFORT,
  finishTurn,
  fitChatEffort,
  markRetryable,
  MAX_RECONNECT_ATTEMPTS,
  messagesFromTranscript,
  nextTurnCursor,
  readEventStream,
  reconnectDelay,
  resumeTurn,
  startTurn,
  STOPPED_REASON,
  turnCursor,
  turnEventsUrl,
  withTurnError,
  type ChatAction,
  type ChatActiveTurn,
  type ChatAttachment,
  type ChatLastTurn,
  type ChatState,
  type ConversationListItem,
  type TurnCursor,
} from "@/lib/assistant-chat";
import {
  editQueuedMessage,
  enqueueMessage,
  pauseReason,
  queueStatus,
  readStoredQueue,
  removeQueuedMessage,
  requeueFirst,
  withdrawTurn,
  writeStoredQueue,
  type QueuedMessage,
} from "@/lib/assistant-chat-queue";
import { clearConversation, createChatEpoch } from "@/lib/assistant-chat-clear";
import { afterDeletion, bulkDeleteConfirmation, conversationsOlderThan, describeDays } from "@/lib/assistant-history";
import { ChatQueue } from "./ChatQueue";
import { ChatSidebar } from "./ChatSidebar";
import { ChatMessageList, attachmentUrl } from "./ChatMessages";
import { ChatComposer, type ComposerAttachment } from "./ChatComposer";
import { ClaudeSpark } from "./ClaudeSpark";
import { ChatModelPicker, useChatModelChoice } from "./ChatModelPicker";
import { PendingApprovalsBar, PendingSendHint } from "./PendingApprovalsBanner";

const API = "/api/assistant/conversations";

interface ConversationDetail {
  id: string;
  title: string;
  model: string | null;
  providerId: string | null;
  effort: string | null;
  messages: DisplayMessage[];
  actions: ChatAction[];
  attachments: (ChatAttachment & { size: number; sent: boolean })[];
  /** A reply running now: follow its events after `after` (older servers leave these out). */
  activeTurn?: ChatActiveTurn | null;
  /** The last reply, when nothing runs: a failed / interrupted one offers Retry. */
  lastTurn?: ChatLastTurn | null;
}

/**
 * Shared width of the conversation column. The message list, composer and
 * disclaimer all use it so they stay aligned. 768px on phones/tablets, 1024px
 * from the `lg` breakpoint (1024px viewport) and 1088px from `2xl` (1536px),
 * so laptop and wide screens use more of the empty space either side.
 * Long-form prose inside messages keeps its own readable measure (see
 * ChatMessages); code blocks, tables and cards use the full column.
 */
const CHAT_COLUMN_CLASS = "mx-auto w-full max-w-3xl lg:max-w-[64rem] 2xl:max-w-[68rem]";

const SUGGESTIONS = [
  "What failed in the last day, and why?",
  "Rename CLAUDE.md to AGENTS.md on all my repositories",
  "Summarize the tasks waiting for review",
];

const EMPTY: ChatState = { messages: [], actions: [] };

/** How a streamed turn ended. `res` is null when the request never got a response. */
interface TurnOutcome {
  res: Response | null;
  failed: boolean;
  /** Stopped (or no longer followed). */
  aborted: boolean;
  error?: string;
  /** Refused because a reply is already running in the conversation (409). */
  busy?: boolean;
  /** The turn no longer exists (the conversation was cleared elsewhere). */
  gone?: boolean;
}

const isAbortError = (err: unknown) => (err as { name?: string } | null)?.name === "AbortError";

/** Waits `ms`, or rejects with an AbortError when `signal` aborts first. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

let localSeq = 0;
const localId = () => `local-${Date.now()}-${++localSeq}`;

async function errorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    return body.error || fallback;
  } catch {
    return fallback;
  }
}

/** How many conversations GET /api/assistant/conversations returns (listConversations()). */
const LIST_LIMIT = 50;

function setUrl(id: string | null) {
  const url = id ? `/chat?c=${encodeURIComponent(id)}` : "/chat";
  if (typeof window !== "undefined" && window.location.pathname + window.location.search !== url) {
    window.history.replaceState(null, "", url);
  }
}

export function ChatApp() {
  const searchParams = useSearchParams();
  const [conversations, setConversations] = useState<ConversationListItem[]>([]);
  const [listLoading, setListLoading] = useState(true);
  // "Manage history" → Auto-delete chats: days, or null for never (the default).
  const [autoDeleteDays, setAutoDeleteDays] = useState<number | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(searchParams.get("c"));
  const [title, setTitle] = useState<string>("");
  const [chat, setChat] = useState<ChatState>(EMPTY);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  // Actions whose decision is being sent (one card, or a group's / the bar's "all").
  const [decidingIds, setDecidingIds] = useState<string[]>([]);
  // Messages waiting for the current reply to finish, the reason the queue is paused
  // (error / stop), and pending actions the user chose to send past ("Send anyway").
  // `conv` is the conversation the queue belongs to (it's stored per conversation).
  const [queueState, setQueueState] = useState<{ conv: string | null; items: QueuedMessage[] }>({ conv: null, items: [] });
  const queue = queueState.items;
  const [queuePaused, setQueuePaused] = useState<string | null>(null);
  const [ignoredActions, setIgnoredActions] = useState<ReadonlySet<string>>(() => new Set());
  // A message is on its way (set synchronously, before `busy`), so the queue never sends two at once.
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);
  // The history is being cleared: new messages wait in the queue until it's done.
  const [clearing, setClearing] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // The card "Jump to" scrolled to (highlighted briefly), and whether a message was sent
  // while actions were still waiting (the hint above the input).
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [sentWhilePending, setSentWhilePending] = useState(false);
  // Re-derive expiry now and then, so a card left open turns "Expired" on its own.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  // Composer pickers: "" = automatic provider / the connection's own model. They carry over
  // to a new chat; opening a conversation switches to what it last used. A hand-off from
  // Home (?q=…&provider=…&model=…&effort=…) starts with what was picked there, so its first
  // message (sent on mount, below) and the reply box use the same choice.
  const { providerChoice, setProviderChoice, modelChoice, setModelChoice, setEffortChoice, effort, options: modelOptions, pickerProps } = useChatModelChoice(
    !searchParams.get("c") && homePromptFromParams(searchParams) ? homeModelChoice(searchParams) : {},
  );
  // Following a reply: aborting stops following it (the reply itself carries on server-side).
  const abortRef = useRef<AbortController | null>(null);
  // The turn being followed (for Stop) — its conversation and, once known, its id.
  const turnRef = useRef<{ convId: string; turnId: string | null; controller: AbortController } | null>(null);
  // Re-reading the conversation after a send was refused as busy: the queue waits for it.
  const [resyncing, setResyncing] = useState(false);
  const creatingRef = useRef<Promise<string> | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  // Which conversation the visible state belongs to (guards against late responses).
  const activeRef = useRef<string | null>(conversationId);
  // Which view of it: bumped by every resetView(), so a turn from before a clear (same
  // conversation id) can't add late text, tool results or confirmation cards.
  const epochRef = useRef(createChatEpoch());
  // Conversations cleared while this page is open (a refused queued message isn't requeued into them).
  const clearsRef = useRef(new Map<string, number>());
  const clearCount = (id: string) => clearsRef.current.get(id) ?? 0;

  /**
   * Empties everything shown for a conversation — messages, tool calls and results,
   * Approve / Reject cards, the queue, composer files — and stops following the reply in
   * flight (it carries on on the server).
   * The one reset for switching conversations, starting a new chat and clearing the
   * history; a new piece of per-conversation chat state should be reset here too.
   */
  const resetView = useCallback((conv: string | null, queueItems: QueuedMessage[] = []) => {
    abortRef.current?.abort();
    abortRef.current = null;
    turnRef.current = null;
    epochRef.current.next();
    activeRef.current = conv;
    setChat(EMPTY);
    setAttachments([]);
    setBusy(false);
    setDecidingIds([]);
    setQueueState({ conv, items: queueItems });
    setQueuePaused(null);
    setIgnoredActions(new Set());
    setHighlightedId(null);
    setSentWhilePending(false);
    setResyncing(false);
    stickToBottomRef.current = true;
  }, []);

  const loadList = useCallback(async (): Promise<ConversationListItem[] | null> => {
    try {
      const res = await fetch(API, { cache: "no-store" });
      if (!res.ok) throw new Error(await errorMessage(res, "Couldn't load conversations"));
      const body = (await res.json()) as {
        conversations: ConversationListItem[];
        autoDeleteDays?: number | null;
        autoDeleted?: number;
        autoDeletedIds?: string[];
      };
      setConversations(body.conversations);
      setAutoDeleteDays(body.autoDeleteDays ?? null);
      if (body.autoDeletedIds?.length) {
        const n = body.autoDeletedIds.length;
        toast.message(`Auto-deleted ${n} chat${n === 1 ? "" : "s"} not used in ${describeDays(body.autoDeleteDays ?? null)}.`);
        dropDeleted(body.autoDeletedIds); // the open chat may have been one of them
      }
      return body.conversations;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't load conversations");
      return null;
    } finally {
      setListLoading(false);
    }
    // dropDeleted() only uses refs and state setters (through newChat()/resetView()).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function openConversation(id: string) {
    resetView(id, readStoredQueue(id));
    setConversationId(id);
    setUrl(id);
    setSidebarOpen(false);
    return syncConversation(id);
  }

  /**
   * Loads the conversation as stored and shows it: the history, its cards, and either the
   * reply still running (reattached: it keeps streaming from where the saved history ends)
   * or the last reply's failure with Retry. `quiet` re-reads an open conversation in place
   * (after a refused send, or coming back online) without the loading state or touching
   * the composer.
   */
  async function syncConversation(id: string, opts: { quiet?: boolean } = {}) {
    if (opts.quiet) setResyncing(true);
    else setLoadingConversation(true);
    let follow: ChatActiveTurn | null = null;
    try {
      const res = await fetch(`${API}/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (res.status === 404) {
        if (activeRef.current !== id) return;
        toast.error("That conversation doesn't exist (or isn't yours).");
        setQueueState({ conv: null, items: [] });
        writeStoredQueue(id, []);
        activeRef.current = null;
        setConversationId(null);
        setUrl(null);
        return;
      }
      if (!res.ok) throw new Error(await errorMessage(res, "Couldn't load the conversation"));
      const d = (await res.json()) as ConversationDetail;
      if (activeRef.current !== id) return;
      // Already following this reply here: nothing to re-read.
      if (opts.quiet && abortRef.current) return;
      setTitle(d.title);
      const loaded: ChatState = { messages: messagesFromTranscript(d.messages), actions: d.actions };
      setChat(d.activeTurn ? resumeTurn(loaded) : withTurnError(loaded, d.lastTurn));
      follow = d.activeTurn ?? null;
      if (opts.quiet) return;
      if (d.messages.length) {
        setProviderChoice(d.providerId ?? "");
        setModelChoice(chatModelChoice(d.model));
        setEffortChoice(fitChatEffort(d.effort, ["low", "medium", "high", "xhigh", "max"]) ?? DEFAULT_CHAT_EFFORT);
      }
      // Files attached but not sent yet go back into the composer.
      setAttachments(
        d.attachments
          .filter((a) => !a.sent)
          .map((a) => ({ localId: localId(), name: a.name, size: a.size, mimeType: a.mimeType, status: "ready" as const, attachmentId: a.id, previewUrl: a.mimeType.startsWith("image/") ? attachmentUrl(id, a.id) : undefined })),
      );
    } catch (err) {
      if (!opts.quiet) toast.error(err instanceof Error ? err.message : "Couldn't load the conversation");
    } finally {
      if (activeRef.current === id) {
        if (opts.quiet) setResyncing(false);
        else setLoadingConversation(false);
      }
      // A reply still running: keep following it from where the stored history ends.
      if (follow && activeRef.current === id && !abortRef.current) void attachTurn(id, follow);
    }
  }

  /** Follows a reply that's already running (opened mid-turn, from another tab or device, or after a reload). */
  async function attachTurn(convId: string, turn: ChatActiveTurn) {
    const epoch = epochRef.current.current();
    const outcome = await streamTurn(
      convId,
      (signal) => fetch(turnEventsUrl(convId, turn.id, turn.after), { cache: "no-store", signal }),
      turnCursor(turn.id, turn.after),
    );
    if (activeRef.current === convId && epochRef.current.isCurrent(epoch) && !outcome.gone) setQueuePaused(pauseReason(outcome));
  }

  // The Home hero's hand-off (/chat?q=…&workload=…&repo=…, see assistantHrefFor()): sent once
  // as the first message of a new chat, so the assistant turns it into tasks straight away.
  const handoffRef = useRef(false);
  useEffect(() => {
    void loadList();
    const initial = searchParams.get("c");
    if (initial) void openConversation(initial);
    const prompt = homePromptFromParams(searchParams);
    if (!initial && prompt && !handoffRef.current) {
      handoffRef.current = true;
      setUrl(null); // drop ?q so a reload doesn't send it again
      void send(
        assistantMessageFor(prompt, {
          workload: getWorkloadPlugin(prompt.workload)?.label ?? null,
          repo: prompt.repo ? prompt.repo.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).pop() ?? null : null,
        }),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the newest message in view while it streams, unless the user scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [chat, queue]);

  // Leaving the page only stops following a reply; it carries on on the server.
  useEffect(() => () => abortRef.current?.abort(), []);

  // Coming back (tab visible again, back online) while not following anything: when the
  // open conversation has a reply running (started elsewhere, or this page lost the stream),
  // re-read it, which reattaches.
  useEffect(() => {
    async function onReturn() {
      if (document.visibilityState === "hidden") return;
      const id = activeRef.current;
      if (!id || abortRef.current || sendingRef.current) return;
      const list = await loadList();
      if (activeRef.current !== id || abortRef.current || sendingRef.current) return;
      if (list?.some((c) => c.id === id && c.running)) void syncConversation(id, { quiet: true });
    }
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("online", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("online", onReturn);
    };
    // syncConversation() only uses refs and state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Decided elsewhere (the Inbox, another tab, Slack): while the open conversation shows pending
  // actions and nothing is streaming here, check now and then whether the server still has them
  // pending — or a decision turn started — and re-read the conversation if not.
  const localPending = pendingApprovals(chat.actions).length;
  useEffect(() => {
    if (!conversationId || localPending === 0) return;
    const id = conversationId;
    const t = setInterval(async () => {
      if (document.visibilityState === "hidden" || abortRef.current || sendingRef.current || activeRef.current !== id) return;
      const list = await loadList();
      const row = list?.find((c) => c.id === id);
      if (!row || activeRef.current !== id || abortRef.current || sendingRef.current) return;
      if (row.running || row.pendingActions !== localPending) void syncConversation(id, { quiet: true });
    }, 10_000);
    return () => clearInterval(t);
    // syncConversation() only uses refs and state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, localPending, loadList]);

  // While a reply runs in any listed conversation, keep the list's indicators fresh.
  const anyRunning = conversations.some((c) => c.running);
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(() => void loadList(), 5_000);
    return () => clearInterval(t);
  }, [anyRunning, loadList]);

  // Keep the queue with its conversation, so it survives a reload like the history does.
  useEffect(() => {
    if (queueState.conv) writeStoredQueue(queueState.conv, queueState.items);
  }, [queueState]);

  function newChat() {
    // The old conversation's queue stays stored with it and resumes when it's reopened.
    resetView(null);
    creatingRef.current = null;
    setConversationId(null);
    setUrl(null);
    setTitle("");
    setInput("");
    setSidebarOpen(false);
  }

  /**
   * "Clear history": after confirming, empties the conversation here, in localStorage and
   * on the server. A reply in flight is aborted first (here and server-side), so nothing
   * late lands in the cleared chat, and its pending approvals can no longer be decided.
   */
  async function clearHistory() {
    const id = conversationId;
    if (!id) return;
    const ok = await confirm({
      title: "Clear conversation history?",
      description:
        "Every message, tool result and pending approval in this conversation is removed, with its attached files and queued messages. The assistant won't see any of it again. Tasks it created are kept.",
      confirmLabel: "Clear history",
      variant: "destructive",
    });
    if (!ok || activeRef.current !== id) return;
    setClearing(true);
    try {
      const result = await clearConversation<ConversationDetail>({
        conversationId: id,
        fetchImpl: (url, init) => fetch(url, init),
        resetView: () => {
          clearsRef.current.set(id, clearCount(id) + 1);
          resetView(id);
        },
      });
      if (!result.ok) {
        toast.error(result.error);
        if (activeRef.current === id) void openConversation(id); // show what's really stored
        return;
      }
      const cleared = result.conversation;
      if (activeRef.current === id) setTitle(cleared.title);
      setConversations((list) => list.map((c) => (c.id === id ? { ...c, title: cleared.title, pendingActions: 0 } : c)));
    } finally {
      setClearing(false);
    }
  }

  /** The current conversation's id, creating the conversation on first use (first message or file). */
  async function ensureConversation(): Promise<string> {
    if (conversationId) return conversationId;
    if (!creatingRef.current) {
      creatingRef.current = (async () => {
        const res = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        if (!res.ok) throw new Error(await errorMessage(res, "Couldn't start a conversation"));
        const d = (await res.json()) as ConversationDetail;
        activeRef.current = d.id;
        setQueueState((q) => (q.conv ? q : { ...q, conv: d.id }));
        setConversationId(d.id);
        setTitle(d.title);
        setUrl(d.id);
        setConversations((list) => [{ id: d.id, title: d.title, model: d.model, pendingActions: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, ...list]);
        return d.id;
      })();
      creatingRef.current.catch(() => {
        creatingRef.current = null;
      });
    }
    return creatingRef.current;
  }

  async function uploadFiles(files: File[]) {
    const items: { item: ComposerAttachment; file: File }[] = files.map((file) => {
      const check = checkAttachment(file.name, file.type, file.size);
      return {
        file,
        item: {
          localId: localId(),
          name: file.name,
          size: file.size,
          mimeType: check.ok ? check.mimeType : file.type || "application/octet-stream",
          status: check.ok ? "uploading" : "error",
          ...(!check.ok && { error: check.message }),
        },
      };
    });
    setAttachments((list) => [...list, ...items.map((i) => i.item)]);
    // Too big, wrong type…: the chip says why too, but a paste should never fail silently.
    for (const { item } of items) if (item.status === "error") toast.error(item.error ?? `${item.name} can't be attached.`);
    const toUpload = items.filter((i) => i.item.status === "uploading");
    if (!toUpload.length) return;
    // Attaching still works (the provider can be changed before sending); say so up front.
    const unsupported = unsupportedAttachmentsMessage(
      modelOptions.effective?.type,
      toUpload.map(({ item }): AttachmentKind => (item.mimeType.startsWith("image/") ? "image" : item.mimeType === "application/pdf" ? "pdf" : "text")),
    );
    if (unsupported) toast.warning(unsupported);
    let id: string;
    try {
      id = await ensureConversation();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      setAttachments((list) => list.map((a) => (toUpload.some((u) => u.item.localId === a.localId) ? { ...a, status: "error", error: message } : a)));
      return;
    }
    await Promise.all(
      toUpload.map(async ({ item, file }) => {
        const form = new FormData();
        form.append("file", file, file.name);
        try {
          const res = await fetch(`${API}/${encodeURIComponent(id)}/attachments`, { method: "POST", body: form });
          if (!res.ok) throw new Error(await errorMessage(res, "Upload failed"));
          const body = (await res.json()) as { attachments: (ChatAttachment & { size: number })[] };
          const saved = body.attachments[0];
          setAttachments((list) =>
            list.map((a) =>
              a.localId === item.localId
                ? {
                    ...a,
                    status: "ready",
                    attachmentId: saved.id,
                    mimeType: saved.mimeType,
                    size: saved.size,
                    previewUrl: saved.mimeType.startsWith("image/") ? attachmentUrl(id, saved.id) : undefined,
                  }
                : a,
            ),
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : "Upload failed";
          setAttachments((list) => list.map((a) => (a.localId === item.localId ? { ...a, status: "error", error: message } : a)));
        }
      }),
    );
  }

  function removeAttachment(id: string) {
    const item = attachments.find((a) => a.localId === id);
    setAttachments((list) => list.filter((a) => a.localId !== id));
    if (item?.attachmentId && conversationId) {
      void fetch(`${API}/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(item.attachmentId)}`, { method: "DELETE" }).catch(() => {});
    }
  }

  /**
   * Follows one turn's events into the chat; resolves when the turn ends, with how it went.
   * `request` opens the stream (the POST that starts the turn, or a GET that reattaches from
   * `start`). The turn runs on the server whatever happens here: a stream that drops is
   * resumed from the last seq applied (nextTurnCursor() skips anything seen twice), and
   * aborting — switching away, leaving the page — only stops following it.
   */
  async function streamTurn(convId: string, request: (signal: AbortSignal) => Promise<Response>, start: TurnCursor = turnCursor()): Promise<TurnOutcome> {
    const controller = new AbortController();
    abortRef.current = controller;
    turnRef.current = { convId, turnId: start.turnId, controller };
    setBusy(true);
    stickToBottomRef.current = true;
    const epoch = epochRef.current.current();
    // Still the view this turn started in (not switched away, not cleared).
    const live = () => activeRef.current === convId && epochRef.current.isCurrent(epoch);
    const apply = (fn: (s: ChatState) => ChatState) => {
      if (live()) setChat(fn);
    };
    let cursor = start;
    let first: Response | null = null;
    const seen: { error?: string; stopped?: boolean } = {};
    let attempts = 0;
    const resume = (signal: AbortSignal) => fetch(turnEventsUrl(convId, cursor.turnId!, cursor.seq), { cache: "no-store", signal });
    let open = request;
    try {
      for (;;) {
        let res: Response | null = null;
        try {
          res = await open(controller.signal);
        } catch (err) {
          // Never reached the server with a turn to resume: that's the outcome.
          if (isAbortError(err) || !cursor.turnId) throw err;
        }
        if (res && !first) first = res;
        if (res && (!res.ok || !res.body)) {
          if (!cursor.turnId) {
            // Refused before a turn started (busy, no provider, …).
            const message = await errorMessage(res, "The assistant couldn't answer.");
            apply((s) => applyEvent(s, { type: "error", message }));
            return { res, failed: true, aborted: false, error: message, busy: res.status === 409 };
          }
          if (res.status === 404) {
            cursor = { ...cursor, end: { status: "gone", error: null } };
            break;
          }
          res = null; // a server hiccup: try again
        }
        if (res?.body) {
          try {
            await readEventStream(res.body, (event) => {
              const step = nextTurnCursor(cursor, event);
              cursor = step.cursor;
              if (turnRef.current?.controller === controller && cursor.turnId) turnRef.current.turnId = cursor.turnId;
              if (!step.apply) return;
              attempts = 0;
              if (event.type === "error") seen.error = event.message;
              if (event.type === "done" && event.stopReason === STOPPED_REASON) seen.stopped = true;
              apply((s) => applyEvent(s, event));
            });
          } catch (err) {
            if (isAbortError(err)) throw err;
            // Dropped mid-stream: resume below.
          }
          // Ended properly, or an old server's stream (no turn id: its end is the end).
          if (cursor.end || !cursor.turnId) break;
        }
        if (++attempts > MAX_RECONNECT_ATTEMPTS) {
          const message = "Lost the connection to this reply. It may still be running: reload the page to catch up.";
          seen.error = message;
          apply((s) => applyEvent(s, { type: "error", message }));
          break;
        }
        await sleep(reconnectDelay(attempts - 1), controller.signal);
        open = resume;
      }
      const end = cursor.end;
      if (end?.status === "gone") {
        // Cleared (or replaced) elsewhere: show what's really stored.
        if (live()) void syncConversation(convId, { quiet: true });
        return { res: first, failed: false, aborted: false, gone: true };
      }
      if (end && (end.status === "failed" || end.status === "interrupted")) {
        if (!seen.error) {
          seen.error = end.error || "The assistant failed.";
          apply((s) => applyEvent(s, { type: "error", message: seen.error! }));
        }
        apply(markRetryable);
      }
      apply((s) => finishTurn(s));
      return { res: first, failed: seen.error !== undefined, aborted: !!seen.stopped, error: seen.error };
    } catch (err) {
      if (isAbortError(err)) {
        apply((s) => finishTurn(s));
        return { res: first, failed: false, aborted: true };
      }
      const message = err instanceof Error ? err.message : "Connection lost.";
      apply((s) => applyEvent(s, { type: "error", message }));
      return { res: first, failed: true, aborted: false, error: message };
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (turnRef.current?.controller === controller) turnRef.current = null;
      if (live()) setBusy(false);
      void loadList();
      // The shell's Assistant badge / "needs you" count follow pending approvals.
      if (typeof window !== "undefined") window.dispatchEvent(new Event(SHELL_REFRESH_EVENT));
    }
  }

  /**
   * Stop: asks the server to end the running reply (it keeps what was written so far); the
   * stream then ends by itself. With nothing running there, just stop following.
   */
  async function stop() {
    const id = turnRef.current?.convId ?? conversationId;
    if (id) {
      try {
        const res = await fetch(`${API}/${encodeURIComponent(id)}/stop`, { method: "POST" });
        if (res.ok && ((await res.json()) as { stopped?: boolean }).stopped) return;
      } catch {
        /* fall through */
      }
    }
    abortRef.current?.abort();
  }

  /** Retry after a reply that failed or was interrupted: the assistant answers the saved history again. */
  async function retry() {
    const id = conversationId;
    if (!id || busy || clearing || sendingRef.current) return;
    const epoch = epochRef.current.current();
    setChat((s) => resumeTurn(s));
    const outcome = await streamTurn(id, (signal) =>
      fetch(`${API}/${encodeURIComponent(id)}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: providerChoice, model: modelChoice, ...(effort ? { effort } : {}) }),
        signal,
      }),
    );
    if (activeRef.current !== id || !epochRef.current.isCurrent(epoch)) return;
    if (outcome.busy) void syncConversation(id, { quiet: true });
    else if (outcome.res && !outcome.res.ok) setChat((s) => markRetryable(s));
    else if (!outcome.gone) setQueuePaused(pauseReason(outcome));
  }

  function updateQueue(fn: (items: QueuedMessage[]) => QueuedMessage[]) {
    setQueueState((q) => ({ ...q, items: fn(q.items) }));
  }

  /** Puts a queued message the server refused back at the front of its conversation's queue. */
  function requeue(convId: string, message: QueuedMessage) {
    if (activeRef.current === convId) setQueueState((q) => (q.conv === convId ? { ...q, items: requeueFirst(q.items, message) } : q));
    else writeStoredQueue(convId, requeueFirst(readStoredQueue(convId), message));
  }

  /** The composer's send: straight away when the assistant is free, otherwise into the queue. */
  async function send(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    const ready = attachments.filter((a) => a.status === "ready" && a.attachmentId);
    if (!text && !ready.length) return;
    if (attachments.some((a) => a.status === "uploading")) {
      toast.error("Wait for the files to finish uploading.");
      return;
    }
    const files: ChatAttachment[] = ready.map((a) => ({ id: a.attachmentId!, name: a.name, mimeType: a.mimeType, size: a.size }));
    if (pendingApprovals(chat.actions).length > 0) setSentWhilePending(true);
    // Failed uploads stay so the user sees why; sent (or queued) ones leave the composer.
    const clearComposer = () => {
      setInput("");
      setAttachments((list) => list.filter((a) => a.status === "error"));
    };
    // Busy (or clearing), or earlier messages still waiting (held or paused): join the queue, in order.
    if (busy || clearing || sendingRef.current || queue.length > 0) {
      updateQueue((items) => enqueueMessage(items, { id: localId(), text, attachments: files }));
      clearComposer();
      // Sending while the queue is paused means "carry on".
      if (!busy && !clearing && !sendingRef.current) setQueuePaused(null);
      return;
    }
    const sent = await sendMessage(text, files, { onStart: clearComposer });
    // Refused before anything was sent (e.g. no API connection): give the draft back.
    if (sent.refused && sent.started && activeRef.current === sent.convId) {
      setAttachments((list) => [...ready, ...list.filter((a) => !ready.some((r) => r.localId === a.localId))]);
      setInput((current) => current || text);
    }
  }

  /**
   * Sends one message as a new turn and streams the reply. A queued message (`queued`)
   * the server refuses goes back to the front of the queue; a turn that errors or is
   * stopped pauses the queue.
   */
  async function sendMessage(
    text: string,
    files: ChatAttachment[],
    opts: { queued?: QueuedMessage; onStart?: () => void },
  ): Promise<{ refused: boolean; started: boolean; convId: string | null }> {
    const { queued } = opts;
    sendingRef.current = true;
    setSending(true);
    try {
      let id: string;
      try {
        id = await ensureConversation();
      } catch (err) {
        const message = err instanceof Error ? err.message : "Couldn't start a conversation";
        toast.error(message);
        if (queued) {
          updateQueue((items) => requeueFirst(items, queued));
          setQueuePaused(pauseReason({ failed: true, aborted: false, refused: true, error: message }));
        }
        return { refused: true, started: false, convId: null };
      }
      opts.onStart?.();
      const epoch = epochRef.current.current();
      const clears = clearCount(id);
      setChat((s) => startTurn(s, { text, attachments: files }));
      const outcome = await streamTurn(id, (signal) =>
        fetch(`${API}/${encodeURIComponent(id)}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(chatMessageBody(text, files.map((a) => a.id), { providerId: providerChoice, model: modelChoice, effort })),
          signal,
        }),
      );
      const refused = !!outcome.res && !outcome.res.ok;
      const live = activeRef.current === id && epochRef.current.isCurrent(epoch);
      // Cleared meanwhile: the message went with the history (it's not requeued).
      if (clearCount(id) !== clears) return { refused, started: true, convId: id };
      if (outcome.busy) {
        // A reply is already running here (started in another tab or device): one turn at a
        // time, so this message waits in the queue, and the running reply is followed here.
        if (live) setChat((s) => withdrawTurn(s));
        requeue(id, queued ?? { id: localId(), text, attachments: files });
        if (!queued) toast.message("The assistant is still replying in this conversation. Your message is queued and is sent when it finishes.");
        if (live) void syncConversation(id, { quiet: true });
        return { refused: false, started: true, convId: id };
      }
      if (refused && queued) {
        // Nothing was stored (busy, no provider, …): back into the queue, not shown twice.
        if (live) setChat((s) => withdrawTurn(s));
        requeue(id, queued);
      }
      // Each finished turn decides: paused (with why) or free to continue.
      if (live) setQueuePaused(pauseReason({ ...outcome, refused: refused && !!queued }));
      return { refused, started: true, convId: id };
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  // The queue's state, and sending its head whenever it's ready (one turn at a time).
  const status = useMemo(
    () =>
      queueStatus({
        queue,
        busy: busy || sending || clearing || loadingConversation || resyncing || decidingIds.length > 0 || queueState.conv !== conversationId,
        paused: queuePaused,
        state: chat,
        ignoredActions,
      }),
    [queue, busy, sending, clearing, loadingConversation, resyncing, decidingIds, queueState.conv, conversationId, queuePaused, chat, ignoredActions],
  );
  useEffect(() => {
    if (status.kind !== "ready" || sendingRef.current || !conversationId) return;
    const next = status.next;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sending is the effect: the head leaves the queue as it goes out
    updateQueue((items) => removeQueuedMessage(items, next.id));
    void sendMessage(next.text, next.attachments, { queued: next });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  function editQueued(id: string, text: string) {
    const item = queue.find((m) => m.id === id);
    if (item && !text.trim() && !item.attachments.length) {
      removeQueued(id);
      return;
    }
    updateQueue((items) => editQueuedMessage(items, id, text));
  }

  function removeQueued(id: string) {
    const item = queue.find((m) => m.id === id);
    updateQueue((items) => removeQueuedMessage(items, id));
    // Its files were uploaded but never sent: remove them too.
    if (item && conversationId) {
      for (const a of item.attachments) {
        void fetch(`${API}/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(a.id)}`, { method: "DELETE" }).catch(() => {});
      }
    }
  }

  /**
   * Approve / Reject one or several pending actions — a card, a grouped card's "all" or the
   * pending bar. One request (…/actions/:id, or …/actions for several), one decision turn: the
   * server claims each action atomically, runs or discards it, posts the results into the
   * conversation and the assistant reports back once. The same path as the Inbox's chat items.
   */
  async function decideMany(targets: ChatAction[], decision: "approve" | "reject") {
    if (!conversationId || busy || clearing || sendingRef.current || !targets.length) return;
    const id = conversationId;
    const ids = targets.map((a) => a.id);
    setDecidingIds(ids);
    const epoch = epochRef.current.current();
    // The "Approved: …" lines arrive as the turn's first events (notes), so every tab shows them once.
    setChat((s) => ({
      ...s,
      actions: s.actions.map((a) => (ids.includes(a.id) ? { ...a, status: decision === "approve" ? "running" : "rejected" } : a)),
    }));
    try {
      const url = ids.length === 1
        ? `${API}/${encodeURIComponent(id)}/actions/${encodeURIComponent(ids[0])}`
        : `${API}/${encodeURIComponent(id)}/actions`;
      const outcome = await streamTurn(id, (signal) =>
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(ids.length === 1 ? { decision } : { decision, actionIds: ids }),
          signal,
        }),
      );
      // Switched away or cleared meanwhile: this decision's outcome no longer belongs on screen.
      if (activeRef.current !== id || !epochRef.current.isCurrent(epoch)) return;
      // Already decided elsewhere (another tab, the Inbox), or cleared there: show the real state.
      if (outcome.res && (outcome.res.status === 409 || outcome.res.status === 404)) {
        toast.error(outcome.error ?? "This was already decided elsewhere (another tab or the Inbox).");
        await openConversation(id);
      } else setQueuePaused(pauseReason(outcome));
    } finally {
      if (epochRef.current.isCurrent(epoch)) setDecidingIds([]);
      if (typeof window !== "undefined") window.dispatchEvent(new Event(SHELL_REFRESH_EVENT));
    }
  }

  function decide(action: ChatAction, decision: "approve" | "reject") {
    return decideMany([action], decision);
  }

  /** The bar's Approve / Reject (one) and Approve all / Reject all: the same decision as the cards. */
  function decideByIds(actionIds: string[], decision: "approve" | "reject") {
    const targets = chat.actions.filter((a) => actionIds.includes(a.id) && a.status === "pending");
    if (targets.length) void decideMany(targets, decision);
  }

  /** The bar's "Review": scroll the first pending card into view and highlight it briefly. */
  function jumpToAction(actionId: string) {
    const el = typeof document !== "undefined" ? document.getElementById(approvalCardDomId(actionId)) : null;
    if (!el) return;
    stickToBottomRef.current = false;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    // Keyboard users land on the card's first button.
    const first = el.querySelector<HTMLElement>("button:not([disabled])");
    first?.focus({ preventScroll: true });
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    setHighlightedId(actionId);
    highlightTimer.current = setTimeout(() => setHighlightedId(null), JUMP_HIGHLIGHT_MS);
  }
  useEffect(() => () => {
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
  }, []);

  async function rename(id: string, newTitle: string) {
    const res = await fetch(`${API}/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: newTitle }),
    });
    if (!res.ok) {
      toast.error(await errorMessage(res, "Couldn't rename the conversation"));
      return;
    }
    setConversations((list) => list.map((c) => (c.id === id ? { ...c, title: newTitle } : c)));
    if (id === conversationId) setTitle(newTitle);
  }

  /** Forgets deleted conversations here: their stored queues, and the open one (→ a new chat). */
  function dropDeleted(ids: readonly string[]) {
    for (const id of ids) writeStoredQueue(id, []);
    const open = activeRef.current;
    setConversations((list) => afterDeletion(list, ids, open).conversations);
    if (afterDeletion([], ids, open).activeDeleted) newChat();
  }

  /** "Manage history" → Delete all chats / Delete chats older than…: confirm, delete, refresh the list. */
  async function bulkDelete(scope: { kind: "all" } | { kind: "olderThan"; days: number }) {
    const matching = scope.kind === "all" ? conversations.length : conversationsOlderThan(conversations, scope.days).length;
    // (The list holds the latest LIST_LIMIT chats; when it's full, older ones may exist beyond it.)
    if (scope.kind === "olderThan" && matching === 0 && conversations.length < LIST_LIMIT) {
      toast.message(`No chats older than ${describeDays(scope.days)}.`);
      return;
    }
    const ok = await confirm({ ...bulkDeleteConfirmation(scope, matching), variant: "destructive" });
    if (!ok) return;
    const res = await fetch(API, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(scope.kind === "all" ? { all: true } : { olderThanDays: scope.days }),
    });
    if (!res.ok) {
      toast.error(await errorMessage(res, "Couldn't delete the chats"));
      return;
    }
    const { deleted, ids } = (await res.json()) as { deleted: number; ids: string[] };
    dropDeleted(ids);
    toast.success(deleted === 0 ? "No chats to delete." : deleted === 1 ? "Deleted 1 chat." : `Deleted ${deleted} chats.`);
    void loadList(); // the list only shows the latest 50: fetch what's left
  }

  /** "Manage history" → Auto-delete chats: saved per user and applied at once. */
  async function changeAutoDelete(days: number | null) {
    const previous = autoDeleteDays;
    if (days === previous) return;
    if (days !== null) {
      const matching = conversationsOlderThan(conversations, days).length;
      if (matching > 0) {
        const ok = await confirm({
          title: `Auto-delete chats older than ${describeDays(days)}?`,
          description: `Chats you haven't used for ${describeDays(days)} will be deleted automatically from now on, starting with ${matching === 1 ? "1 chat" : `${matching} chats`} right away. Tasks they created are kept.`,
          confirmLabel: "Turn on",
          variant: "destructive",
        });
        if (!ok) return;
      }
    }
    setAutoDeleteDays(days);
    const res = await fetch(`/api/assistant/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoDeleteDays: days }),
    });
    if (!res.ok) {
      setAutoDeleteDays(previous);
      toast.error(await errorMessage(res, "Couldn't save the auto-delete setting"));
      return;
    }
    const { autoDeletedIds } = (await res.json()) as { autoDeletedIds?: string[] };
    if (autoDeletedIds?.length) dropDeleted(autoDeletedIds);
    toast.success(days === null ? "Chats are no longer deleted automatically." : `Chats not used for ${describeDays(days)} are deleted automatically.`);
    void loadList();
  }

  async function remove(id: string) {
    const c = conversations.find((x) => x.id === id);
    const ok = await confirm({
      title: "Delete conversation?",
      description: `"${c?.title ?? "This conversation"}" and its attached files will be deleted. Tasks it created are kept.`,
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!ok) return;
    const res = await fetch(`${API}/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) {
      toast.error(await errorMessage(res, "Couldn't delete the conversation"));
      return;
    }
    dropDeleted([id]); // its queue goes with it; the open chat switches to a new one
  }

  const empty = chat.messages.length === 0 && queue.length === 0 && !loadingConversation;
  // The open conversation shows as running while its reply streams here, before the list catches up.
  const sidebarConversations = busy && conversationId ? conversations.map((c) => (c.id === conversationId && !c.running ? { ...c, running: true } : c)) : conversations;
  const banner = pendingBanner(chat.actions, { now, decidingIds, busy: busy || clearing || sending, loading: loadingConversation });
  const sendHint = pendingSendHint(banner?.count ?? 0, sentWhilePending);
  const composer = (
    <ChatComposer
      value={input}
      onChange={setInput}
      attachments={attachments}
      onAttachFiles={(files) => void uploadFiles(files)}
      onRemoveAttachment={removeAttachment}
      onSend={() => void send()}
      onStop={() => void stop()}
      busy={busy}
      autoFocus
      placeholder={empty ? "How can I help you today?" : busy ? "Queue a message — it's sent when the reply finishes…" : "Reply…"}
      footer={
        <ChatModelPicker {...pickerProps} disabled={busy} />
      }
    />
  );

  return (
    <div className="w-full flex min-h-[320px] flex-1 overflow-hidden rounded-xl border border-border bg-background">
      <ChatSidebar
        conversations={sidebarConversations}
        activeId={conversationId}
        loading={listLoading}
        onSelect={(id) => void openConversation(id)}
        onNew={newChat}
        onRename={(id, t) => void rename(id, t)}
        onDelete={(id) => void remove(id)}
        onDeleteAll={() => void bulkDelete({ kind: "all" })}
        onDeleteOlderThan={(days) => void bulkDelete({ kind: "olderThan", days })}
        autoDeleteDays={autoDeleteDays}
        onAutoDeleteChange={(days) => void changeAutoDelete(days)}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 px-3">
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            aria-label="Show conversations"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground md:hidden"
          >
            <Menu className="size-4" />
          </button>
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{conversationId ? title || "New conversation" : "New chat"}</h1>
          {conversationId && !empty && (
            <button
              type="button"
              onClick={() => void clearHistory()}
              disabled={clearing}
              aria-label="Clear history"
              title="Clear history"
              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              <Eraser className="size-4" />
            </button>
          )}
          {conversationId && (
            <button
              type="button"
              onClick={newChat}
              aria-label="New chat"
              title="New chat"
              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <SquarePen className="size-4" />
            </button>
          )}
        </header>

        {empty ? (
          <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-8">
            <h2 className="mb-8 flex items-center gap-3 text-center text-2xl sm:text-3xl font-medium tracking-tight text-foreground">
              <ClaudeSpark className="size-7 sm:size-8" />
              What should we get done?
            </h2>
            <div className="w-full max-w-2xl lg:max-w-3xl">{composer}</div>
            <div className="mt-4 flex w-full max-w-2xl lg:max-w-3xl flex-wrap justify-center gap-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void send(s)}
                  className="rounded-full border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                >
                  {s}
                </button>
              ))}
            </div>
            <p className="mt-6 max-w-md text-center text-xs text-muted-foreground">
              The assistant can look up your tasks and repositories and create, edit, start or cancel tasks for you. Bulk and
              destructive changes wait for your approval. Prefer a form?{" "}
              <Link href="/tasks/new" className="underline underline-offset-2 hover:text-foreground">
                Create a task manually
              </Link>
              .
            </p>
          </div>
        ) : (
          <>
            <div
              ref={scrollRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              }}
              className="flex-1 overflow-y-auto"
            >
              <div className={`${CHAT_COLUMN_CLASS} px-4 sm:px-6 py-6`}>
                {loadingConversation ? (
                  <p className="text-sm text-muted-foreground">Loading conversation…</p>
                ) : (
                  <ChatMessageList
                    messages={chat.messages}
                    actions={chat.actions}
                    conversationId={conversationId}
                    onDecide={(a, d) => void decide(a, d)}
                    onDecideAll={(list, d) => void decideMany(list, d)}
                    decidingIds={decidingIds}
                    busy={busy}
                    highlightedId={highlightedId}
                    onRetry={() => void retry()}
                  />
                )}
                {!loadingConversation && (
                  <ChatQueue
                    queue={queue}
                    status={status}
                    onEdit={editQueued}
                    onRemove={removeQueued}
                    onResume={() => setQueuePaused(null)}
                    onSendAnyway={() =>
                      setIgnoredActions((prev) => new Set([...prev, ...chat.actions.filter((a) => a.status === "pending").map((a) => a.id)]))
                    }
                  />
                )}
              </div>
            </div>
            <div className={`${CHAT_COLUMN_CLASS} shrink-0 px-3 sm:px-6 pb-3 sm:pb-4`}>
              <PendingApprovalsBar
                view={banner}
                onDecide={(id, d) => decideByIds([id], d)}
                onDecideAll={decideByIds}
                onReview={jumpToAction}
              />
              <PendingSendHint hint={sendHint} />
              {composer}
              <p className="mt-2 min-w-0 text-center text-[11px] text-pretty break-words text-muted-foreground" data-testid="chat-disclaimer">
                The assistant acts on your behalf and can make mistakes — check what it prepares before approving.
              </p>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
