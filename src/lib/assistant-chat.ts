// The chat page's state — pure, so it's unit-tested without a browser
// (src/lib/__tests__/assistant-chat.test.ts). The page (src/components/chat/ChatApp.tsx)
// loads a conversation's transcript with messagesFromTranscript(), then feeds every
// server-sent AssistantEvent through applyEvent() while a turn streams.
import type { DisplayMessage, ToolResultView, ActionSummary } from "./assistant";
import { toolResultView } from "./assistant";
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
}

export interface ChatState {
  messages: ChatMessageView[];
  actions: ChatAction[];
}

/** The events of src/lib/assistant-runtime.ts (AssistantEvent), as JSON. */
export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; isError: boolean; result: unknown }
  | { type: "confirmation_required"; action: ChatAction }
  | { type: "action_result"; action: ChatAction }
  | { type: "done"; conversationId: string; stopReason: string | null }
  | { type: "error"; message: string };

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
    default:
      return state;
  }
}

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
  update_task: ["Editing a task", "Edited a task"],
  start_task: ["Starting a task", "Started a task"],
  cancel_task: ["Cancelling a task", "Prepared a cancellation"],
  create_tasks: ["Creating tasks", "Created tasks"],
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
};

/** Every MCP tool the chat offers gets a row label; unlisted ones read "Running list skills…" / "Ran list skills". */
function fallbackLabels(name: string): [string, string] {
  const words = name.replace(/_/g, " ");
  return [`Running ${words}`, `Ran ${words}`];
}

export function toolCallLabel(call: Pick<ChatToolCall, "name" | "status" | "result">): string {
  const [running, done] = TOOL_LABELS[call.name] ?? fallbackLabels(call.name);
  if (call.status === "running") return `${running}…`;
  if (call.status === "error") return `${running} failed`;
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
