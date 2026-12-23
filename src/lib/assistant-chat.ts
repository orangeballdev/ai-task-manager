// The chat page's state — pure, so it's unit-tested without a browser
// (src/lib/__tests__/assistant-chat.test.ts). The page (src/components/chat/ChatApp.tsx)
// loads a conversation's transcript with messagesFromTranscript(), then feeds every
// server-sent AssistantEvent through applyEvent() while a turn streams.
//
// Turns run in the background on the server (src/lib/assistant-turns.ts). Opening a
// conversation whose turn is still running shows the saved history, then resumeTurn() and
// the turn's events after `activeTurn.after`; a stream that drops is resumed from the last
// seq seen (turnCursor() / nextTurnCursor() skip anything already applied).
import type { DisplayMessage, ToolResultView, ActionSummary } from "./assistant";
import { toolResultView } from "./assistant";
import { CALL_CONNECTED_TOOL, LIST_CONNECTED_TOOLS } from "./external-call-view";
import { EFFORT_LEVELS, normalizeEffort, type TaskEffort } from "./effort";
import { modelSupportsEffort } from "./models";

/** A conversation in the sidebar (GET /api/assistant/conversations). */
export interface ConversationListItem {
  id: string;
  title: string;
  model: string | null;
  /** Where it was started ("app", "slack" or "webhook"); older servers leave it out. */
  source?: string;
  pendingActions: number;
  /** A reply is running in it right now (older servers leave it out). */
  running?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** An action awaiting (or past) the user's decision — publicAction() in assistant-store.ts. */
export interface ChatAction {
  id: string;
  toolName: string;
  status: "pending" | "running" | "executed" | "failed" | "rejected";
  summary: ActionSummary | null;
  input: unknown;
  result: unknown;
  /** Approved by a webhook run's guardrails, not a person (older servers leave it out). */
  autoApproved?: boolean;
  createdAt: string;
  decidedAt: string | null;
  /** When a pending action stops being approvable (src/lib/assistant-approvals.ts); older servers leave it out. */
  expiresAt?: string | null;
}

/** A file attached to a message or waiting in the composer. */
export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  kind?: "text" | "image" | "pdf";
  sent?: boolean;
}

export interface ChatToolCall {
  id: string;
  name: string;
  input: unknown;
  status: "running" | "done" | "error";
  result?: ToolResultView;
}

export type ChatPart = { type: "text"; text: string } | { type: "tool"; call: ChatToolCall };

export interface ChatMessageView {
  key: string;
  role: "user" | "assistant" | "system";
  /** User / system text. Assistant text is in `parts`. */
  text: string;
  parts: ChatPart[];
  attachments?: ChatAttachment[];
  /** The assistant is still writing this one. */
  streaming?: boolean;
  /** An error that ended this turn. */
  error?: string;
  /** The turn failed or was interrupted: the error offers Retry. */
  retryable?: boolean;
}

export interface ChatState {
  messages: ChatMessageView[];
  actions: ChatAction[];
}

/** How a turn ended (TurnStatus in src/lib/assistant-turns.ts); "gone" = it no longer exists (cleared). */
export type ChatTurnStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted" | "gone";

/**
 * The events of src/lib/assistant-runtime.ts (AssistantEvent) as recorded by a turn, as JSON:
 * each carries its `seq` within the turn and the `turnId`. A stream starts with `attached`
 * and ends with `turn_end`; one that ends without `turn_end` was cut off.
 */
export type ChatEvent = (
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; isError: boolean; result: unknown }
  | { type: "confirmation_required"; action: ChatAction }
  | { type: "action_result"; action: ChatAction }
  | { type: "done"; conversationId: string; stopReason: string | null }
  | { type: "error"; message: string }
  | { type: "note"; text: string }
  | { type: "attached"; turnId: string }
  | { type: "turn_end"; turnId: string; status: ChatTurnStatus; error: string | null }
) & { seq?: number; turnId?: string };

/** What GET /api/assistant/conversations/:id says about turns (ConversationTurnInfo on the server). */
export interface ChatActiveTurn {
  id: string;
  kind: string;
  startedAt: string;
  /** The seq of the last event the returned history already includes: subscribe after it. */
  after: number;
}
export interface ChatLastTurn {
  id: string;
  kind: string;
  status: Exclude<ChatTurnStatus, "running" | "gone">;
  error: string | null;
  finishedAt: string | null;
}

/** stopReason of the `done` a turn ends with when the user pressed Stop. */
export const STOPPED_REASON = "stopped";

let keySeq = 0;
function nextKey(prefix: string): string {
  keySeq += 1;
  return `${prefix}-${keySeq}`;
}

/**
 * The short label a decision note gets in the transcript ("Approved: Create 3 tasks…"),
 * or null for a user message that isn't one. The note itself (decisionNote() in
 * assistant.ts) carries the raw result for the model.
 */
export function describeSystemNote(text: string): string | null {
  if (text.startsWith("[The user asked to retry")) return "Retried the interrupted reply";
  const m = /^\[The user (approved|rejected) action \S+ \("(.*?)"\)/.exec(text);
  if (!m) return null;
  return `${m[1] === "approved" ? "Approved" : "Rejected"}: ${m[2]}`;
}

/** The stored transcript as chat messages; consecutive assistant messages (one per model call) are merged into one turn. */
export function messagesFromTranscript(transcript: DisplayMessage[]): ChatMessageView[] {
  const out: ChatMessageView[] = [];
  transcript.forEach((m, i) => {
    if (m.role === "user") {
      if (m.system) {
        out.push({ key: `m${i}`, role: "system", text: describeSystemNote(m.text) ?? m.text, parts: [] });
        return;
      }
      out.push({ key: `m${i}`, role: "user", text: m.text, parts: [], ...(m.attachments?.length && { attachments: m.attachments }) });
      return;
    }
    const parts: ChatPart[] = [];
    if (m.text) parts.push({ type: "text", text: m.text });
    for (const c of m.toolCalls ?? []) {
      parts.push({
        type: "tool",
        call: { id: c.id, name: c.name, input: c.input, status: !c.result ? "done" : c.result.isError ? "error" : "done", ...(c.result && { result: c.result }) },
      });
    }
    const prev = out[out.length - 1];
    if (prev && prev.role === "assistant") prev.parts.push(...parts);
    else out.push({ key: `m${i}`, role: "assistant", text: "", parts });
  });
  return out;
}

/** Adds the user's message and an empty, streaming assistant turn (before the request is sent). */
export function startTurn(state: ChatState, user: { text: string; attachments?: ChatAttachment[] } | { system: string }): ChatState {
  const userMsg: ChatMessageView =
    "system" in user
      ? { key: nextKey("sys"), role: "system", text: user.system, parts: [] }
      : { key: nextKey("user"), role: "user", text: user.text, parts: [], ...(user.attachments?.length && { attachments: user.attachments }) };
  return {
    ...state,
    messages: [...state.messages, userMsg, { key: nextKey("asst"), role: "assistant", text: "", parts: [], streaming: true }],
  };
}

function updateLastAssistant(state: ChatState, fn: (m: ChatMessageView) => ChatMessageView): ChatState {
  const idx = state.messages.length - 1;
  const last = state.messages[idx];
  if (!last || last.role !== "assistant") {
    const created = fn({ key: nextKey("asst"), role: "assistant", text: "", parts: [], streaming: true });
    return { ...state, messages: [...state.messages, created] };
  }
  const messages = state.messages.slice();
  messages[idx] = fn(last);
  return { ...state, messages };
}

function updateToolCall(m: ChatMessageView, id: string, fn: (c: ChatToolCall) => ChatToolCall): ChatMessageView {
  return { ...m, parts: m.parts.map((p) => (p.type === "tool" && p.call.id === id ? { type: "tool", call: fn(p.call) } : p)) };
}

function upsertAction(actions: ChatAction[], action: ChatAction): ChatAction[] {
  const i = actions.findIndex((a) => a.id === action.id);
  if (i === -1) return [...actions, action];
  const next = actions.slice();
  next[i] = action;
  return next;
}

/** Applies one streamed event. */
export function applyEvent(state: ChatState, event: ChatEvent): ChatState {
  switch (event.type) {
    case "text":
      return updateLastAssistant(state, (m) => {
        const parts = m.parts.slice();
        const last = parts[parts.length - 1];
        if (last && last.type === "text") parts[parts.length - 1] = { type: "text", text: last.text + event.text };
        else parts.push({ type: "text", text: event.text });
        return { ...m, parts };
      });
    case "tool_call":
      return updateLastAssistant(state, (m) => ({
        ...m,
        parts: [...m.parts, { type: "tool", call: { id: event.id, name: event.name, input: event.input, status: "running" } }],
      }));
    case "tool_result": {
      const view = toolResultView(event.name, event.result, event.isError);
      return updateLastAssistant(state, (m) => updateToolCall(m, event.id, (c) => ({ ...c, status: view.isError ? "error" : "done", result: view })));
    }
    case "confirmation_required":
    case "action_result":
      return { ...state, actions: upsertAction(state.actions, event.action) };
    case "done":
      return finishTurn(state);
    case "error":
      return updateLastAssistant(state, (m) => ({ ...m, streaming: false, error: event.message }));
    case "note":
      return addNote(state, event.text);
    default:
      return state;
  }
}

/**
 * A transcript line from the turn itself ("Approved: …", "Retried the interrupted reply"),
 * followed by the streaming reply it leads to.
 */
function addNote(state: ChatState, text: string): ChatState {
  const note: ChatMessageView = { key: nextKey("sys"), role: "system", text, parts: [] };
  const messages = state.messages.slice();
  const last = messages[messages.length - 1];
  if (last && last.role === "assistant" && last.streaming && last.parts.length === 0 && !last.error) {
    messages.splice(messages.length - 1, 0, note);
    return { ...state, messages };
  }
  if (last && last.role === "assistant" && last.streaming) messages[messages.length - 1] = { ...last, streaming: false };
  messages.push(note, { key: nextKey("asst"), role: "assistant", text: "", parts: [], streaming: true });
  return { ...state, messages };
}

/**
 * Reattaching to a running turn: its reply (the last assistant message, when the saved
 * history already has part of it) streams again, or an empty one is added to stream into.
 * A previous error on it is cleared (Retry).
 */
export function resumeTurn(state: ChatState): ChatState {
  const last = state.messages[state.messages.length - 1];
  if (last && last.role === "assistant") {
    const messages = state.messages.slice();
    messages[messages.length - 1] = { ...last, streaming: true, error: undefined, retryable: undefined };
    return { ...state, messages };
  }
  return { ...state, messages: [...state.messages, { key: nextKey("asst"), role: "assistant", text: "", parts: [], streaming: true }] };
}

/**
 * The last turn's failure (failed, or interrupted by a server restart) on a conversation
 * loaded afterwards: shown on the last reply, with Retry.
 */
export function withTurnError(state: ChatState, lastTurn: Pick<ChatLastTurn, "status" | "error"> | null | undefined): ChatState {
  if (!lastTurn || (lastTurn.status !== "failed" && lastTurn.status !== "interrupted")) return state;
  const error = lastTurn.error || (lastTurn.status === "interrupted" ? "This reply was interrupted before it finished." : "The assistant failed.");
  const last = state.messages[state.messages.length - 1];
  if (last && last.role === "assistant") {
    const messages = state.messages.slice();
    messages[messages.length - 1] = { ...last, streaming: false, error, retryable: true };
    return { ...state, messages };
  }
  if (!last) return state;
  return { ...state, messages: [...state.messages, { key: nextKey("asst"), role: "assistant", text: "", parts: [], error, retryable: true }] };
}

/** Marks the error that ended the current turn retryable (a live turn that failed). */
export function markRetryable(state: ChatState): ChatState {
  const last = state.messages[state.messages.length - 1];
  if (!last || last.role !== "assistant" || !last.error) return state;
  const messages = state.messages.slice();
  messages[messages.length - 1] = { ...last, retryable: true };
  return { ...state, messages };
}

/** Where a client following a turn is: which turn, the last seq applied, and how it ended. */
export interface TurnCursor {
  turnId: string | null;
  seq: number;
  end: { status: ChatTurnStatus; error: string | null } | null;
}

export function turnCursor(turnId: string | null = null, seq = 0): TurnCursor {
  return { turnId, seq, end: null };
}

/**
 * Feeds one streamed event through the cursor: `apply` is false for stream framing
 * (`attached`, `turn_end`) and for an event already applied (a resumed stream overlapping
 * the last one), so every event is shown exactly once.
 */
export function nextTurnCursor(cursor: TurnCursor, event: ChatEvent): { cursor: TurnCursor; apply: boolean } {
  if (event.type === "attached") return { cursor: { ...cursor, turnId: event.turnId }, apply: false };
  if (event.type === "turn_end") return { cursor: { ...cursor, turnId: cursor.turnId ?? event.turnId, end: { status: event.status, error: event.error } }, apply: false };
  if (typeof event.seq === "number") {
    if (event.seq <= cursor.seq) return { cursor, apply: false };
    return { cursor: { ...cursor, seq: event.seq, turnId: cursor.turnId ?? event.turnId ?? null }, apply: true };
  }
  return { cursor, apply: true };
}

/** GET URL that resumes a turn's events after `after`. */
export function turnEventsUrl(conversationId: string, turnId: string, after: number): string {
  return `/api/assistant/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}/events?after=${Math.max(0, after)}`;
}

/** How long to wait before resuming a dropped stream: 0.5s, 1s, 2s, 4s, then every 5s. */
export function reconnectDelay(attempt: number): number {
  return Math.min(5_000, 500 * 2 ** Math.max(0, attempt));
}

/** Give up resuming a stream after this many failed attempts in a row (about a minute). */
export const MAX_RECONNECT_ATTEMPTS = 15;

/** Marks the streaming turn finished (also when the stream ends without a `done`). */
export function finishTurn(state: ChatState, error?: string): ChatState {
  const last = state.messages[state.messages.length - 1];
  if (!last || last.role !== "assistant" || (!last.streaming && !error)) return state;
  return updateLastAssistant(state, (m) => ({
    ...m,
    streaming: false,
    parts: m.parts.map((p) => (p.type === "tool" && p.call.status === "running" ? { type: "tool", call: { ...p.call, status: "done" } } : p)),
    ...(error && !m.error && { error }),
  }));
}

/**
 * Splits a server-sent-events buffer into the events it completes. Returns the parsed
 * events and the unfinished remainder to prepend to the next chunk. Lines other than
 * `data:` (comments, blank keep-alives) and malformed JSON are skipped.
 */
export function parseSseBuffer(buffer: string): { events: ChatEvent[]; rest: string } {
  const events: ChatEvent[] = [];
  const normalized = buffer.replace(/\r\n/g, "\n");
  const chunks = normalized.split("\n\n");
  const rest = chunks.pop() ?? "";
  for (const chunk of chunks) {
    const data = chunk
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      events.push(JSON.parse(data) as ChatEvent);
    } catch {
      /* skip a malformed event */
    }
  }
  return { events, rest };
}

/** Reads a `text/event-stream` body, calling `onEvent` for each event until it ends. */
export async function readEventStream(body: ReadableStream<Uint8Array>, onEvent: (e: ChatEvent) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseSseBuffer(buffer);
    buffer = parsed.rest;
    parsed.events.forEach(onEvent);
  }
  const tail = parseSseBuffer(`${buffer}${decoder.decode()}\n\n`);
  tail.events.forEach(onEvent);
}

/** Sidebar groups, newest first: Today, Yesterday, Previous 7 days, Previous 30 days, Older. */
export function groupConversations<T extends { updatedAt: string }>(items: T[], now: Date = new Date()): { label: string; items: T[] }[] {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 24 * 60 * 60 * 1000;
  const buckets: { label: string; from: number; items: T[] }[] = [
    { label: "Today", from: startOfToday, items: [] },
    { label: "Yesterday", from: startOfToday - day, items: [] },
    { label: "Previous 7 days", from: startOfToday - 7 * day, items: [] },
    { label: "Previous 30 days", from: startOfToday - 30 * day, items: [] },
    { label: "Older", from: -Infinity, items: [] },
  ];
  const sorted = [...items].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  for (const item of sorted) {
    const t = Date.parse(item.updatedAt);
    (buckets.find((b) => t >= b.from) ?? buckets[buckets.length - 1]).items.push(item);
  }
  return buckets.filter((b) => b.items.length).map(({ label, items }) => ({ label, items }));
}

/** Present-tense / past-tense labels for a tool call row ("Listing repositories" → "Listed repositories"). */
const TOOL_LABELS: Record<string, [string, string]> = {
  list_repositories: ["Looking up repositories", "Looked up repositories"],
  list_tasks: ["Searching tasks", "Searched tasks"],
  get_task: ["Reading a task", "Read a task"],
  get_task_stats: ["Counting tasks", "Counted tasks"],
  list_teams: ["Looking up teams", "Looked up teams"],
  list_providers: ["Looking up AI providers", "Looked up AI providers"],
  update_provider: ["Changing AI provider settings", "Prepared AI provider settings"],
  update_task: ["Editing a task", "Edited a task"],
  start_task: ["Starting a task", "Started a task"],
  cancel_task: ["Cancelling a task", "Prepared a cancellation"],
  create_tasks: ["Creating tasks", "Created tasks"],
  list_agents: ["Looking up agents", "Looked up agents"],
  give_agent_task: ["Giving an agent a task", "Gave an agent a task"],
  get_task_logs: ["Reading task logs", "Read task logs"],
  send_task_message: ["Messaging the agent", "Messaged the agent"],
  review_task: ["Reviewing a task", "Reviewed a task"],
  delete_task: ["Deleting a task", "Prepared a deletion"],
  list_task_files: ["Listing a task's files", "Listed a task's files"],
  read_task_file: ["Reading a task's file", "Read a task's file"],
  get_download_url: ["Getting a download link", "Got a download link"],
  list_files: ["Browsing Files", "Browsed Files"],
  search_files: ["Searching Files", "Searched Files"],
  get_file_info: ["Reading file details", "Read file details"],
  read_file: ["Reading a file", "Read a file"],
  delete_file: ["Deleting a file", "Prepared a deletion"],
  move_file: ["Moving a file", "Moved a file"],
  update_repository: ["Changing repository settings", "Prepared repository settings"],
  get_team: ["Reading a team", "Read a team"],
  list_storage_connections: ["Looking up storage", "Looked up storage"],
  get_docs: ["Reading the docs", "Read the docs"],
  list_mcp_servers: ["Looking up MCP servers", "Looked up MCP servers"],
  list_secrets: ["Looking up Vault secrets", "Looked up Vault secrets"],
  grant_agent_secret: ["Granting a secret", "Prepared a secret grant"],
  revoke_agent_secret: ["Revoking a secret", "Prepared a secret revocation"],
};

/** Every MCP tool the chat offers gets a row label; unlisted ones read "Running list skills…" / "Ran list skills". */
function fallbackLabels(name: string): [string, string] {
  const words = name.replace(/_/g, " ");
  return [`Running ${words}`, `Ran ${words}`];
}

/** Rows for connected servers name the server and the tool ("Used get_stats on analytics"). */
function connectedLabels(name: string, input: unknown): [string, string] | null {
  if (name !== LIST_CONNECTED_TOOLS && name !== CALL_CONNECTED_TOOL) return null;
  const i = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const server = typeof i.server === "string" ? i.server.trim() : "";
  if (name === LIST_CONNECTED_TOOLS) {
    return server ? [`Looking up tools on ${server}`, `Looked up tools on ${server}`] : ["Looking up connected servers", "Looked up connected servers"];
  }
  const what = `${typeof i.tool === "string" && i.tool ? i.tool : "a tool"} on ${server || "a connected server"}`;
  return [`Using ${what}`, `Used ${what}`];
}

export function toolCallLabel(call: Pick<ChatToolCall, "name" | "status" | "result"> & { input?: unknown }): string {
  const connected = connectedLabels(call.name, call.input);
  const [running, done] = connected ?? TOOL_LABELS[call.name] ?? fallbackLabels(call.name);
  if (call.status === "running") return `${running}…`;
  if (call.status === "error") return `${running} failed`;
  if (call.result?.awaitingActionId && connected) return `${running} — waiting for your approval`;
  if (call.result?.awaitingActionId) return call.name === "create_tasks" ? "Prepared tasks for your approval" : `${done} — waiting for your approval`;
  if (call.name === "create_tasks" && call.result) {
    const n = call.result.tasks.length;
    return n ? `Created ${n} task${n === 1 ? "" : "s"}` : done;
  }
  return done;
}

// ---------------------------------------------------------------------------
// Provider / model / effort pickers in the composer
// ---------------------------------------------------------------------------

/** Effort the composer starts on (the server's DEFAULT_ASSISTANT_EFFORT). */
export const DEFAULT_CHAT_EFFORT: TaskEffort = "medium";

/**
 * The effort levels a provider type and model can take — the same rules as the server's
 * fitEffortToProvider(): Codex tops out at `high`, OpenAI connections take none, and neither
 * do Claude models from before effort existed. An empty list hides the effort picker.
 */
export function chatEffortLevels(providerType: string | null | undefined, model: string | null | undefined): TaskEffort[] {
  if (providerType === "openai") return [];
  if (providerType === "codex-cli") return ["low", "medium", "high"];
  if (model && !modelSupportsEffort(model)) return [];
  return [...EFFORT_LEVELS];
}

/**
 * The effort to keep when the levels on offer change (another provider or model): the
 * current one if it's still offered, else the highest offered level below it, else the
 * lowest offered. Null when none are offered.
 */
export function fitChatEffort(current: string | null | undefined, levels: readonly TaskEffort[]): TaskEffort | null {
  if (!levels.length) return null;
  const wanted = normalizeEffort(current) ?? DEFAULT_CHAT_EFFORT;
  if (levels.includes(wanted)) return wanted;
  const rank = EFFORT_LEVELS.indexOf(wanted);
  const below = levels.filter((l) => EFFORT_LEVELS.indexOf(l) < rank);
  return below.length ? below[below.length - 1] : levels[0];
}

/**
 * The JSON body of POST /api/assistant/conversations/:id/messages: the text, the files, and
 * the composer's pickers — provider "" = automatic, model "" = the connection's own, and the
 * effort (already fitted to the levels on offer) left out when there's none.
 */
export function chatMessageBody(
  text: string,
  attachmentIds: string[],
  choice: { providerId: string; model: string; effort: TaskEffort | null },
): { content: string; attachmentIds: string[]; providerId: string; model: string; effort?: TaskEffort } {
  return {
    content: text,
    attachmentIds,
    providerId: choice.providerId,
    model: choice.model,
    ...(choice.effort ? { effort: choice.effort } : {}),
  };
}

/** The composer's model choice from a saved conversation model ("default" etc. = the connection's own). */
export function chatModelChoice(saved: string | null | undefined): string {
  const m = saved?.trim() ?? "";
  return ["", "default", "auto", "smart"].includes(m.toLowerCase()) ? "" : m;
}
