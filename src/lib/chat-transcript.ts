// Pure: an assistant conversation shaped for an MCP client (get_chat in src/lib/mcp/chat-tools.ts)
// — a bounded, readable transcript plus the turn state and the actions waiting for the user.
//
// Built on transcriptForDisplay() (src/lib/assistant.ts), so thinking blocks and raw tool
// results are already gone; here tool calls shrink to a one-line summary (name, a short
// redacted view of the input, ok / error / awaiting approval, tasks touched), long texts are cut,
// and only one page of messages is returned (the newest by default), with every cut marked.
import type { ActionSummary, DisplayMessage } from "./assistant";
import type { ConversationTurnInfo, TurnStatus } from "./assistant-turns";

export const DEFAULT_TRANSCRIPT_LIMIT = 20;
export const MAX_TRANSCRIPT_LIMIT = 100;
/** A message's text is cut beyond this many characters (marked `textTruncated`). */
export const MAX_MESSAGE_TEXT_CHARS = 4_000;
/** A tool call's input summary is cut beyond this. */
export const MAX_TOOL_INPUT_CHARS = 300;
/** At most this many lines of a pending action's summary. */
export const MAX_ACTION_LINES = 20;

/** Keys whose values are never shown in a tool call's input summary. */
const SECRET_KEY_RE = /secret|token|password|passwd|api[-_]?key|credential|authorization|private[-_]?key|cookie/i;

export interface ChatToolCallSummary {
  name: string;
  /** Short JSON of the arguments (secret-looking values redacted, cut at MAX_TOOL_INPUT_CHARS). */
  input: string;
  /** "ok", "error", "awaiting_approval", or "no_result" (not answered yet / interrupted). */
  outcome: "ok" | "error" | "awaiting_approval" | "no_result";
  error?: string;
  /** The pending action it created, when it waits for the user's approval. */
  actionId?: string;
  /** Tasks it created or changed. */
  tasks?: { id: string; title: string; status?: string }[];
}

export interface ChatTranscriptMessage {
  /** Position in the whole transcript (0 = oldest). Use it as `before` to page further back. */
  index: number;
  role: "user" | "assistant";
  text: string;
  /** Set when `text` was cut; `textLength` is the full length. */
  textTruncated?: true;
  textLength?: number;
  /** A decision / retry note the app added, not something the user typed. */
  system?: true;
  /** Names of the files attached to this message (never their content). */
  attachments?: string[];
  toolCalls?: ChatToolCallSummary[];
}

export interface ChatTranscriptPage {
  messages: ChatTranscriptMessage[];
  /** Messages in the whole transcript. */
  total: number;
  /** Whether older messages exist before this page. */
  hasOlder: boolean;
  /** Pass as `before` to get the page before this one (null when this page starts at the beginning). */
  olderBefore: number | null;
  /** Whether newer messages exist after this page (only when `before` was given). */
  hasNewer: boolean;
  /** Human-readable note when the page doesn't show everything. */
  note: string | null;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.min(max, Math.max(min, n));
}

function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: `${text.slice(0, max)}… [truncated]`, truncated: true } : { text, truncated: false };
}

/** Copy of `value` with secret-looking keys' values replaced by "[redacted]" (depth-limited). */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[…]";
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) && v !== null && v !== undefined && v !== "" ? "[redacted]" : redactSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function summarizeToolInput(input: unknown): string {
  let json: string;
  try {
    json = JSON.stringify(redactSecrets(input ?? {})) ?? "";
  } catch {
    json = "";
  }
  return cut(json, MAX_TOOL_INPUT_CHARS).text;
}

function summarizeToolCall(call: NonNullable<DisplayMessage["toolCalls"]>[number]): ChatToolCallSummary {
  const r = call.result;
  const outcome: ChatToolCallSummary["outcome"] = !r ? "no_result" : r.awaitingActionId ? "awaiting_approval" : r.isError ? "error" : "ok";
  return {
    name: call.name,
    input: summarizeToolInput(call.input),
    outcome,
    ...(r?.error && { error: cut(r.error, 500).text }),
    ...(r?.awaitingActionId && { actionId: r.awaitingActionId }),
    ...(r?.tasks?.length && { tasks: r.tasks }),
  };
}

function shapeMessage(m: DisplayMessage, index: number): ChatTranscriptMessage {
  const t = cut(m.text, MAX_MESSAGE_TEXT_CHARS);
  return {
    index,
    role: m.role,
    text: t.text,
    ...(t.truncated && { textTruncated: true as const, textLength: m.text.length }),
    ...(m.system && { system: true as const }),
    ...(m.attachments?.length && { attachments: m.attachments.map((a) => a.name) }),
    ...(m.toolCalls?.length && { toolCalls: m.toolCalls.map(summarizeToolCall) }),
  };
}

/**
 * One page of the transcript: the newest `limit` messages (default DEFAULT_TRANSCRIPT_LIMIT,
 * at most MAX_TRANSCRIPT_LIMIT), or with `before`, the `limit` messages before that index.
 */
export function chatTranscriptPage(messages: DisplayMessage[], opts: { limit?: unknown; before?: unknown } = {}): ChatTranscriptPage {
  const total = messages.length;
  const limit = clampInt(opts.limit, 1, MAX_TRANSCRIPT_LIMIT, DEFAULT_TRANSCRIPT_LIMIT);
  const hasBefore = typeof opts.before === "number" && Number.isFinite(opts.before);
  const end = hasBefore ? clampInt(opts.before, 0, total, total) : total;
  const start = Math.max(0, end - limit);
  const page = messages.slice(start, end).map((m, i) => shapeMessage(m, start + i));
  const hasOlder = start > 0;
  const hasNewer = end < total;
  const truncatedTexts = page.filter((m) => m.textTruncated).length;
  const notes: string[] = [];
  if (hasOlder || hasNewer) {
    notes.push(
      total === 0
        ? "No messages."
        : `Showing messages ${page.length ? `${start}–${end - 1}` : "none"} of ${total} (0 = oldest).` +
            (hasOlder ? ` ${start} older message${start === 1 ? "" : "s"} not shown: call again with before: ${start}.` : "") +
            (hasNewer ? ` ${total - end} newer message${total - end === 1 ? "" : "s"} not shown: call without before for the newest.` : ""),
    );
  }
  if (truncatedTexts) notes.push(`${truncatedTexts} long message${truncatedTexts === 1 ? " was" : "s were"} cut at ${MAX_MESSAGE_TEXT_CHARS} characters (textTruncated).`);
  return { messages: page, total, hasOlder, olderBefore: hasOlder ? start : null, hasNewer, note: notes.length ? notes.join(" ") : null };
}

export type ChatTurnState =
  | { state: "running"; turnId: string; kind: string; startedAt: string }
  | { state: Exclude<TurnStatus, "running">; turnId: string; kind: string; error: string | null; finishedAt: string | null }
  | { state: "idle" };

/** The conversation's turn state: a reply running now, else how the last one ended, else idle. */
export function chatTurnState(turns: ConversationTurnInfo): ChatTurnState {
  if (turns.activeTurn) return { state: "running", turnId: turns.activeTurn.id, kind: turns.activeTurn.kind, startedAt: turns.activeTurn.startedAt };
  if (turns.lastTurn) {
    const { id, kind, status, error, finishedAt } = turns.lastTurn;
    if (status !== "running") return { state: status, turnId: id, kind, error, finishedAt };
  }
  return { state: "idle" };
}

export interface PendingChatActionView {
  id: string;
  toolName: string;
  title: string;
  lines: string[];
  linesTruncated?: number;
  destructive: boolean;
  createdAt: string;
  expiresAt: string;
}

/**
 * The actions waiting for the user's Approve / Reject (status pending, not expired), for display
 * only: the user decides them on the card in the chat or in the Inbox.
 */
export function pendingChatActions(
  actions: { id: string; toolName: string; status: string; summary: ActionSummary | null; createdAt: string; expiresAt: string }[],
  now: number = Date.now(),
): PendingChatActionView[] {
  return actions
    .filter((a) => a.status === "pending" && Date.parse(a.expiresAt) > now)
    .map((a) => {
      const lines = a.summary?.lines ?? [];
      return {
        id: a.id,
        toolName: a.toolName,
        title: a.summary?.title ?? a.toolName,
        lines: lines.slice(0, MAX_ACTION_LINES),
        ...(lines.length > MAX_ACTION_LINES && { linesTruncated: lines.length - MAX_ACTION_LINES }),
        destructive: a.summary?.destructive ?? false,
        createdAt: a.createdAt,
        expiresAt: a.expiresAt,
      };
    });
}
