// The platform assistant's agent loop: streams the model's reply, runs the tools it calls
// (src/lib/assistant-tools.ts), turns bulk/destructive writes into pending actions, and
// persists the conversation after every step. See src/lib/assistant.ts for the design.
import Anthropic from "@anthropic-ai/sdk";
import { MIN_ASSISTANT_MAX_TOKENS, ModelRefusalError } from "./anthropic-reply";
import type { TaskEffort } from "./effort";
import { CONNECTED_SERVERS_PROMPT, isConnectedServerTool } from "./connected-servers";
import { reportAnthropicPrompt, reportAnthropicUsage } from "./llm-usage-context";
import { preferencesForChat } from "./user-preferences-store";
import {
  ASSISTANT_SYSTEM_PROMPT,
  MAX_TOOL_ITERATIONS,
  appendUserContent,
  decisionNote,
  repairHistory,
  titleFromMessage,
  type ActionSummary,
} from "./assistant";
import { assistantToolDefinitions, executeAction, isSuccess, prepareToolCall, type AssistantToolContext } from "./assistant-tools";
import {
  ConversationClearedError,
  DEFAULT_CONVERSATION_TITLE,
  claimActions,
  conversationHistory,
  createAction,
  finishAction,
  publicAction,
  releaseActions,
  saveConversation,
} from "./assistant-store";
import { attachmentIdsInHistory, attachmentMarker, expandAttachments, type AttachmentInfo, type LoadedAttachment } from "./assistant-attachments";
import { loadAttachments, markAttachmentsSent } from "./assistant-attachments-store";
import type { AssistantAction, AssistantConversation } from "@/generated/prisma/client";
import { NOOP_CHAT_TELEMETRY, chatToolOutcome, type ChatTurnTelemetry } from "./chat-telemetry";
import {
  TurnStoppedError,
  cancelLocalTurn,
  isTurnRunningLocally,
  runRecordedTurn,
  sweepStaleTurn,
  type ActiveTurn,
  type TurnKind,
  type TurnStore,
} from "./assistant-turns";
import { prismaTurnStore } from "./assistant-turns-store";

/** Streamed to the client as server-sent events (one JSON object per `data:` line). */
export type AssistantEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; isError: boolean; result: unknown }
  | { type: "confirmation_required"; action: ReturnType<typeof publicAction> }
  | { type: "action_result"; action: ReturnType<typeof publicAction> }
  | { type: "done"; conversationId: string; stopReason: string | null }
  | { type: "error"; message: string };

export type Emit = (event: AssistantEvent) => void;

/** One streamed model call. An interface so tests can script the model's replies. */
export interface AssistantModel {
  model: string;
  /** The effort sent with each call (already fitted to the provider), or null for the provider's default. */
  effort?: TaskEffort | null;
  respond(
    params: { system: Anthropic.TextBlockParam[]; tools: Anthropic.Tool[]; messages: Anthropic.MessageParam[] },
    onText: (delta: string) => void,
    signal?: AbortSignal,
    /** Called when the first token of the reply streams in (time-to-first-token telemetry). */
    onFirstToken?: () => void,
  ): Promise<Anthropic.Message>;
}

/** Output budget per response; streaming keeps a large one safe from HTTP timeouts. */
const MAX_OUTPUT_TOKENS = 32000;

/** The real model: Anthropic Messages API, streamed. */
export function anthropicAssistantModel(opts: { apiKey: string; baseURL?: string; model: string; effort?: TaskEffort | null }): AssistantModel {
  const client = new Anthropic({ apiKey: opts.apiKey, ...(opts.baseURL ? { baseURL: opts.baseURL } : {}) });
  return {
    model: opts.model,
    effort: opts.effort ?? null,
    async respond(params, onText, signal, onFirstToken) {
      reportAnthropicPrompt({ system: params.system, messages: params.messages });
      const stream = client.messages.stream(
        {
          model: opts.model,
          // Opus 5.5 thinks by default; effort is the only control. The caller fits it to the
          // model (resolveAssistantModel()), so it's only sent where the model accepts it.
          max_tokens: Math.max(MAX_OUTPUT_TOKENS, MIN_ASSISTANT_MAX_TOKENS),
          ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
          system: params.system,
          tools: params.tools,
          tool_choice: { type: "auto" },
          messages: params.messages,
        },
        { signal },
      );
      stream.on("text", onText);
      // Thinking streams before any text: the first content block of either kind counts.
      if (onFirstToken) {
        stream.on("streamEvent", (event) => {
          if (event.type === "content_block_start" || event.type === "content_block_delta") onFirstToken();
        });
      }
      const message = await stream.finalMessage();
      reportAnthropicUsage(message);
      return message;
    },
  };
}

/** Clamps a tool result so one huge listing can't blow the context window. */
const MAX_TOOL_RESULT_CHARS = 60_000;
function toolResultText(result: unknown): string {
  const text = typeof result === "string" ? result : JSON.stringify(result);
  return text.length > MAX_TOOL_RESULT_CHARS ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}… [truncated — narrow the query]` : text;
}

export { AssistantBusyError } from "./assistant-turns";

/** Whether a turn is running in this conversation (in this process) right now. */
export function isAssistantBusy(id: string): boolean {
  return isTurnRunningLocally(id);
}

/**
 * Whether the conversation has a turn running anywhere (this process or another one whose
 * heartbeat is fresh). A stale one is marked interrupted on the way.
 */
export async function isConversationBusy(id: string, store: TurnStore = prismaTurnStore): Promise<boolean> {
  return isTurnRunningLocally(id) || !!(await sweepStaleTurn(store, id));
}

/**
 * Cancels the turn running in this conversation (if any) because it's being cleared: the
 * model call is aborted, no further events are emitted and nothing more is saved. Resolves
 * once the turn has let go of the conversation, or after `timeoutMs` (a tool that ignores
 * the abort is left to finish; the cleared generation still keeps its writes out of the
 * history). Stop (stopTurn() in assistant-turns.ts) is different: it keeps what was produced.
 */
export async function cancelAssistantTurn(id: string, timeoutMs = 10_000): Promise<void> {
  await cancelLocalTurn(id, new ConversationClearedError(), timeoutMs);
}

/** The cancellation behind an aborted turn signal: cleared (ConversationClearedError) or Stop. */
function throwIfCancelled(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw signal.reason instanceof TurnStoppedError ? new TurnStoppedError() : new ConversationClearedError();
}

function wasCleared(signal: AbortSignal): boolean {
  return signal.aborted && !(signal.reason instanceof TurnStoppedError);
}

function wasStopped(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason instanceof TurnStoppedError;
}

interface LoopOptions {
  conversation: AssistantConversation;
  model: AssistantModel;
  ctx: AssistantToolContext;
  emit: Emit;
  signal?: AbortSignal;
  providerId?: string | null;
  /** Loads this conversation's attached files (defaults to the store); tests can stub it. */
  loadAttachments?: (ids: string[]) => Promise<Map<string, LoadedAttachment>>;
  /** Usage tracking for this turn (traceChatTurn(), src/lib/chat-usage-runtime.ts); none by default. */
  telemetry?: ChatTurnTelemetry;
  /** Where the turn and its events are recorded (the database by default); tests can swap it. */
  turnStore?: TurnStore;
  /** Called with the turn's id once it exists (a background start returns it to the client). */
  onTurnStarted?: (turnId: string) => void;
}

/** Recorded-turn options for runRecordedTurn() from a turn's LoopOptions. */
function recordedTurn(opts: Pick<LoopOptions, "conversation" | "emit" | "turnStore" | "onTurnStarted">, kind: TurnKind) {
  return {
    store: opts.turnStore ?? prismaTurnStore,
    conversationId: opts.conversation.id,
    generation: opts.conversation.generation,
    kind,
    emit: opts.emit,
    onStarted: opts.onTurnStarted,
  };
}

const STOPPED_TOOL_RESULT = "Not run: the user stopped the reply before this tool ran.";

/**
 * Runs the model until it stops calling tools (or MAX_TOOL_ITERATIONS), starting from
 * `history`, which must end with a user message. Saves after every step, with the seq of
 * the turn's last recorded event, so a client reattaching resumes exactly after it.
 *
 * Stop (turn.signal aborted with TurnStoppedError) ends it keeping what was produced: the
 * text streamed so far becomes the assistant's message, and tool calls not run yet get a
 * "not run" result, so the history stays valid for the next message. Clearing ends it
 * without saving anything more.
 */
async function runLoop(
  history: Anthropic.MessageParam[],
  opts: LoopOptions & { turn: ActiveTurn },
  extra: { title?: string } = {},
): Promise<void> {
  const { conversation, model, ctx, turn } = opts;
  const cancel = turn.signal;
  const telemetry = opts.telemetry ?? NOOP_CHAT_TELEMETRY;
  // The caller's signal (if any) and the turn's own (Stop, or cancelAssistantTurn() on clear).
  // The HTTP request is deliberately not one of them: a client going away never stops a turn.
  const signal = opts.signal ? AbortSignal.any([opts.signal, cancel]) : cancel;
  // Once cancelled, nothing more is streamed or recorded (runRecordedTurn() adds the ending).
  const emit: Emit = (event) => {
    if (!cancel.aborted) turn.emit(event);
  };
  // For what has to be recorded even after a Stop (it happened), but never after a clear.
  const emitUnlessCleared: Emit = (event) => {
    if (!wasCleared(cancel)) turn.emit(event);
  };
  const tools = assistantToolDefinitions(ctx.enabledPlugins, { connectedServers: ctx.connectedServers });
  // The user's reply-style preferences (summary, tone, always/never; ≤ the preference budget)
  // go in a second block after the cached prompt, so the shared prefix stays cacheable.
  const replyPrefs = (await preferencesForChat(ctx.userId)).section.trim();
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: ctx.connectedServers ? `${ASSISTANT_SYSTEM_PROMPT}\n\n${CONNECTED_SERVERS_PROMPT}` : ASSISTANT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ...(replyPrefs ? [{ type: "text" as const, text: replyPrefs }] : []),
  ];
  const save = async (h: Anthropic.MessageParam[]) => {
    if (wasCleared(cancel)) throw new ConversationClearedError();
    telemetry.setMessageCount(h.length);
    const checkpoint = await turn.checkpoint();
    return saveConversation(conversation.id, conversation.generation, repairHistory(h), {
      model: model.model,
      providerId: opts.providerId ?? null,
      effort: model.effort ?? null,
      ...extra,
      turn: checkpoint,
    });
  };

  await save(history);
  // Attached files are stored as markers; the model gets their content (loaded once per turn).
  const attachmentIds = attachmentIdsInHistory(history);
  const loaded = attachmentIds.length
    ? await (opts.loadAttachments ?? ((ids: string[]) => loadAttachments(conversation.id, ids)))(attachmentIds)
    : new Map<string, LoadedAttachment>();
  let stopReason: string | null = null;
  // The reply streaming right now (kept if Stop interrupts it), and the tool calls of the
  // last reply while they run (the rest get a "not run" result on Stop).
  let partial = "";
  let inFlight: { calls: Anthropic.ToolUseBlock[]; results: Anthropic.ToolResultBlockParam[] } | null = null;
  try {
    for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
      const messages = attachmentIds.length ? expandAttachments(history, loaded) : history;
      partial = "";
      const message = await telemetry.modelCall(messages.length, (onFirstToken) =>
        model.respond(
          { system, tools, messages },
          (text) => {
            onFirstToken();
            partial += text;
            emit({ type: "text", text });
          },
          signal,
          onFirstToken,
        ),
      );
      // A model that doesn't honour the signal still mustn't act after a clear or a Stop.
      throwIfCancelled(cancel);
      partial = "";
      stopReason = message.stop_reason;
      if (message.stop_reason === "refusal") throw new ModelRefusalError();

      // Append the full content (thinking blocks included) — replayed unchanged next request.
      history = [...history, { role: "assistant", content: message.content }];
      const calls = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (message.stop_reason !== "tool_use" || calls.length === 0) {
        await save(history);
        emit({ type: "done", conversationId: conversation.id, stopReason });
        return;
      }

      const results: Anthropic.ToolResultBlockParam[] = [];
      inFlight = { calls, results };
      for (const call of calls) {
        throwIfCancelled(cancel);
        emit({ type: "tool_call", id: call.id, name: call.name, input: call.input });
        const prepared = await telemetry.toolCall(
          { id: call.id, name: call.name, input: call.input },
          () => prepareToolCall(call.name, call.input, ctx, signal),
          (p) => (p.kind === "confirm" ? { ...chatToolOutcome(p), confirmation: "prepared" } : chatToolOutcome(p)),
        );
        if (prepared.kind === "confirm") {
          const action = await createAction(conversation.id, conversation.generation, call.id, prepared.toolName, prepared.input, prepared.summary);
          telemetry.confirmation(prepared.toolName, "prepared");
          const result = {
            status: "awaiting_confirmation",
            actionId: action.id,
            summary: prepared.summary,
            message: "Not executed yet: the user has been asked to approve or reject this. Tell them what you prepared.",
          };
          results.push({ type: "tool_result", tool_use_id: call.id, content: toolResultText(result) });
          // Recorded even when Stop came while it ran: the card exists and can be decided.
          emitUnlessCleared({ type: "tool_result", id: call.id, name: call.name, isError: false, result });
          emitUnlessCleared({ type: "confirmation_required", action: publicAction(action) });
        } else {
          results.push({ type: "tool_result", tool_use_id: call.id, content: toolResultText(prepared.result), ...(prepared.isError && { is_error: true }) });
          emitUnlessCleared({ type: "tool_result", id: call.id, name: call.name, isError: prepared.isError, result: prepared.result });
        }
      }
      // All results of one assistant message go back in a single user message.
      history = appendUserContent(history, results);
      inFlight = null;
      await save(history);
    }
    telemetry.markError("max_iterations");
    emit({ type: "error", message: `Stopped after ${MAX_TOOL_ITERATIONS} rounds of tool calls. Ask me to continue if there's more to do.` });
    emit({ type: "done", conversationId: conversation.id, stopReason });
  } catch (err) {
    if (wasCleared(cancel)) throw new ConversationClearedError(); // nothing more to save: it was cleared
    if (wasStopped(cancel) || err instanceof TurnStoppedError) {
      await save(stoppedHistory(history, partial, inFlight)).catch(() => {});
      throw new TurnStoppedError();
    }
    await save(history).catch(() => {});
    throw err;
  }
}

/** The history to keep when Stop interrupts a turn (see runLoop()). */
function stoppedHistory(
  history: Anthropic.MessageParam[],
  partial: string,
  inFlight: { calls: Anthropic.ToolUseBlock[]; results: Anthropic.ToolResultBlockParam[] } | null,
): Anthropic.MessageParam[] {
  if (inFlight) {
    const done = new Set(inFlight.results.map((r) => r.tool_use_id));
    const notRun: Anthropic.ToolResultBlockParam[] = inFlight.calls
      .filter((c) => !done.has(c.id))
      .map((c) => ({ type: "tool_result", tool_use_id: c.id, content: STOPPED_TOOL_RESULT, is_error: true }));
    return appendUserContent(history, [...inFlight.results, ...notRun]);
  }
  const last = history[history.length - 1];
  if (partial.trim() && last?.role === "user") return [...history, { role: "assistant", content: [{ type: "text", text: partial }] }];
  return history;
}

/**
 * A new user message: appends it (with a marker per attached file) and lets the model
 * answer, streaming through `emit`. `attachments` must already be checked to be this
 * conversation's unsent files (claimAttachmentsForMessage()); they're marked sent here.
 */
export async function runAssistantTurn(
  opts: LoopOptions & { text: string; attachments?: Pick<AttachmentInfo, "id" | "name" | "mimeType" | "size">[] },
): Promise<void> {
  const { conversation, text } = opts;
  const attachments = opts.attachments ?? [];
  const blocks: Anthropic.TextBlockParam[] = [
    ...attachments.map((a) => ({ type: "text" as const, text: attachmentMarker(a) })),
    ...(text ? [{ type: "text" as const, text }] : []),
  ];
  if (!blocks.length) throw new Error("A message needs text or an attached file.");
  return runRecordedTurn(recordedTurn(opts, "message"), async (turn) => {
    await markAttachmentsSent(attachments.map((a) => a.id));
    const history = appendUserContent(repairHistory(conversationHistory(conversation)), blocks);
    const isFirst = conversationHistory(conversation).length === 0 && conversation.title === DEFAULT_CONVERSATION_TITLE;
    await runLoop(history, { ...opts, turn }, isFirst ? { title: titleFromMessage(text || attachments.map((a) => a.name).join(", ")) } : {});
  });
}

/** The note a retry adds when the history doesn't already end with something to answer. */
export const RETRY_NOTE = "[The user asked to retry: the previous reply was interrupted before it finished. Continue from where it stopped.]";

export class NothingToRetryError extends Error {
  constructor() {
    super("There's nothing to retry in this conversation.");
    this.name = "NothingToRetryError";
  }
}

/**
 * Retries after a turn that failed or was interrupted: the model answers the saved history
 * again (a half-finished tool round is dropped by repairHistory()). When the history already
 * ends with the assistant's words, a note asks it to continue.
 */
export async function retryAssistantTurn(opts: LoopOptions): Promise<void> {
  const { conversation } = opts;
  let history = repairHistory(conversationHistory(conversation));
  if (!history.length) throw new NothingToRetryError();
  return runRecordedTurn(recordedTurn(opts, "retry"), async (turn) => {
    if (history[history.length - 1].role !== "user") {
      history = appendUserContent(history, [{ type: "text", text: RETRY_NOTE }]);
      turn.record({ type: "note", text: "Retried the interrupted reply" });
    }
    await runLoop(history, { ...opts, turn });
  });
}

export class ActionNotPendingError extends Error {
  constructor() {
    super("This action isn't waiting for a decision (it was already approved, rejected, or doesn't exist).");
    this.name = "ActionNotPendingError";
  }
}

/** A claimed action row (claimActions() in assistant-store.ts). */
type ClaimedAction = AssistantAction;
/** A decided action as the chat sees it (publicAction()). */
export type DecidedAction = ReturnType<typeof publicAction>;

/**
 * The user's decision on one or more pending actions of a conversation (one card, a grouped
 * card's "Approve all", the chat's pending bar, an Inbox item). Approve executes each through
 * the same tool handlers (with the services' validation); reject changes nothing. Either way a
 * note per action goes into the history in one user message and — when a model is available —
 * the assistant reports back once, in the same turn.
 *
 * Every entry point shares this: the chat card and bar (POST …/actions[/:actionId]), the Inbox
 * (chat_action items through src/lib/chat-action-decisions.ts), Slack and webhooks. Actions are
 * claimed atomically (pending → running) before anything runs, so a double click, two tabs or
 * the chat and the Inbox at once can never run one twice. `preclaimed` passes rows a caller
 * claimed itself (to answer "already decided" before starting a turn); they're handed back to
 * pending when the turn can't start. `onActionsDecided` fires once every action is finished,
 * before the follow-up reply (the Inbox reports the outcome without waiting for the model).
 */
export async function decideAssistantAction(
  opts: Omit<LoopOptions, "model"> & {
    model: AssistantModel | null;
    decision: "approve" | "reject";
    /** One action … */
    actionId?: string;
    /** … or several (decided in order, with one follow-up reply). */
    actionIds?: string[];
    /** Rows already claimed by the caller (claimActions()); their ids are used instead. */
    preclaimed?: ClaimedAction[];
    onActionsDecided?: (actions: DecidedAction[]) => void;
  },
): Promise<void> {
  const { conversation, decision, ctx } = opts;
  const telemetry = opts.telemetry ?? NOOP_CHAT_TELEMETRY;
  const ids = opts.preclaimed ? opts.preclaimed.map((a) => a.id) : opts.actionIds ?? (opts.actionId ? [opts.actionId] : []);
  let ran = false;
  try {
    await runRecordedTurn(recordedTurn(opts, "decision"), async (turn) => {
      ran = true;
      const cancel = turn.signal;
      const claimed: ClaimedAction[] = opts.preclaimed ?? (await claimActions(conversation.id, conversation.generation, ids));
      if (!claimed.length) throw new ActionNotPendingError();
      const notes: Anthropic.TextBlockParam[] = [];
      const finished: AssistantAction[] = [];
      for (const action of claimed) {
        const summary = JSON.parse(action.summary) as ActionSummary;
        // The transcript's "Approved: …" line, for a client that reattaches before it's saved.
        turn.record({ type: "note", text: `${decision === "approve" ? "Approved" : "Rejected"}: ${summary.title}` });

        let result: unknown;
        let status: "executed" | "failed" | "rejected" = "rejected";
        if (decision === "approve") {
          const startedAt = Date.now();
          const input = JSON.parse(action.input) as Record<string, unknown>;
          try {
            result = await telemetry.toolCall(
              { id: action.toolUseId, name: action.toolName, input },
              () => executeAction(action.toolName, input, ctx),
              (r) => (isSuccess(r) ? { outcome: "ok", confirmation: "approved" } : { outcome: "error", errorType: "tool_error", confirmation: "approved" }),
            );
            status = isSuccess(result) ? "executed" : "failed";
          } catch (err) {
            result = { error: err instanceof Error ? err.message : String(err) };
            status = "failed";
          }
          telemetry.confirmation(action.toolName, "approved", { durationMs: Date.now() - startedAt, ...(status === "failed" ? { errorType: "tool_error" } : {}) });
        } else {
          telemetry.confirmation(action.toolName, "rejected");
        }
        // Cleared while it executed: the action ran (it can't be undone), but its row went with
        // the history and the cleared conversation hears nothing more about it.
        if (wasCleared(cancel)) throw new ConversationClearedError();
        finished.push(await finishAction(action.id, status, status === "rejected" ? undefined : result));
        notes.push({ type: "text", text: decisionNote(action.id, summary, decision, result, { outsideData: isConnectedServerTool(action.toolName) }) });
      }
      try {
        opts.onActionsDecided?.(finished.map(publicAction));
      } catch {
        /* a caller's listener never breaks the turn */
      }

      const history = appendUserContent(repairHistory(conversationHistory(conversation)), notes);
      // The notes are saved before their outcomes are streamed, so a client reattaching in
      // between sees each once.
      telemetry.setMessageCount(history.length);
      await saveConversation(conversation.id, conversation.generation, history, { turn: await turn.checkpoint() });
      for (const a of finished) turn.emit({ type: "action_result", action: publicAction(a) });
      // Stopped while the actions ran: they're recorded, but there's no follow-up reply.
      if (wasStopped(cancel)) throw new TurnStoppedError();
      if (!opts.model) {
        turn.emit({ type: "done", conversationId: conversation.id, stopReason: null });
        return;
      }
      await runLoop(history, { ...opts, model: opts.model, turn });
    });
  } catch (err) {
    // The turn never started (another one is running): give the caller's claims back.
    if (!ran && opts.preclaimed?.length) await releaseActions(opts.preclaimed.map((a) => a.id)).catch(() => {});
    throw err;
  }
}
