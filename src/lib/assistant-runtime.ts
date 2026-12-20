// The platform assistant's agent loop: streams Claude's reply, runs the tools it calls
// (src/lib/assistant-tools.ts), turns bulk/destructive writes into pending actions, and
// persists the conversation after every step. See src/lib/assistant.ts for the design.
import Anthropic from "@anthropic-ai/sdk";
import { MIN_ASSISTANT_MAX_TOKENS, ModelRefusalError } from "./anthropic-reply";
import type { TaskEffort } from "./effort";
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
  claimAction,
  conversationHistory,
  createAction,
  finishAction,
  publicAction,
  saveConversation,
} from "./assistant-store";
import { attachmentIdsInHistory, attachmentMarker, expandAttachments, type AttachmentInfo, type LoadedAttachment } from "./assistant-attachments";
import { loadAttachments, markAttachmentsSent } from "./assistant-attachments-store";
import type { AssistantConversation } from "@/generated/prisma/client";
import { NOOP_CHAT_TELEMETRY, chatToolOutcome, type ChatTurnTelemetry } from "./chat-telemetry";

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

export class AssistantBusyError extends Error {
  constructor() {
    super("The assistant is still answering in this conversation. Wait for it to finish.");
    this.name = "AssistantBusyError";
  }
}

// One turn at a time per conversation (per process): two interleaved turns would both
// append to the same history and break the tool_use/tool_result pairing. Each running
// turn has an AbortController, so clearing the conversation can cancel it.
const running = new Map<string, { controller: AbortController; finished: Promise<void> }>();

/** Whether a turn is running in this conversation (in this process) right now. */
export function isAssistantBusy(id: string): boolean {
  return running.has(id);
}

async function withConversationLock<T>(id: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (running.has(id)) throw new AssistantBusyError();
  const controller = new AbortController();
  let release!: () => void;
  running.set(id, { controller, finished: new Promise<void>((resolve) => (release = resolve)) });
  try {
    return await fn(controller.signal);
  } finally {
    running.delete(id);
    release();
  }
}

/**
 * Cancels the turn running in this conversation (if any): the model call is aborted, no
 * further events are emitted and nothing more is saved. Resolves once the turn has let go
 * of the conversation, or after `timeoutMs` (a tool that ignores the abort is left to
 * finish; the cleared generation still keeps its writes out of the history).
 */
export async function cancelAssistantTurn(id: string, timeoutMs = 10_000): Promise<void> {
  const turn = running.get(id);
  if (!turn) return;
  turn.controller.abort(new ConversationClearedError());
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([turn.finished, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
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
}

/**
 * Runs the model until it stops calling tools (or MAX_TOOL_ITERATIONS), starting from
 * `history`, which must end with a user message. Saves after every step.
 */
async function runLoop(
  history: Anthropic.MessageParam[],
  opts: LoopOptions & { cancel: AbortSignal },
  extra: { title?: string } = {},
): Promise<void> {
  const { conversation, model, ctx, cancel } = opts;
  const telemetry = opts.telemetry ?? NOOP_CHAT_TELEMETRY;
  // The client's signal (if any) and the conversation's own (cancelAssistantTurn()).
  const signal = opts.signal ? AbortSignal.any([opts.signal, cancel]) : cancel;
  // Once cancelled (the history was cleared), nothing more reaches the client.
  const emit: Emit = (event) => {
    if (!cancel.aborted) opts.emit(event);
  };
  const tools = assistantToolDefinitions(ctx.enabledPlugins);
  // The user's reply-style preferences (summary, tone, always/never; ≤ the preference budget)
  // go in a second block after the cached prompt, so the shared prefix stays cacheable.
  const replyPrefs = (await preferencesForChat(ctx.userId)).section.trim();
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: ASSISTANT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ...(replyPrefs ? [{ type: "text" as const, text: replyPrefs }] : []),
  ];
  const save = (h: Anthropic.MessageParam[]) => {
    if (cancel.aborted) throw new ConversationClearedError();
    telemetry.setMessageCount(h.length);
    return saveConversation(conversation.id, conversation.generation, repairHistory(h), {
      model: model.model,
      providerId: opts.providerId ?? null,
      effort: model.effort ?? null,
      ...extra,
    });
  };

  await save(history);
  // Attached files are stored as markers; the model gets their content (loaded once per turn).
  const attachmentIds = attachmentIdsInHistory(history);
  const loaded = attachmentIds.length
    ? await (opts.loadAttachments ?? ((ids: string[]) => loadAttachments(conversation.id, ids)))(attachmentIds)
    : new Map<string, LoadedAttachment>();
  let stopReason: string | null = null;
  try {
    for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
      const messages = attachmentIds.length ? expandAttachments(history, loaded) : history;
      const message = await telemetry.modelCall(messages.length, (onFirstToken) =>
        model.respond({ system, tools, messages }, (text) => { onFirstToken(); emit({ type: "text", text }); }, signal, onFirstToken),
      );
      // A model that doesn't honour the signal still mustn't act after a clear.
      if (cancel.aborted) throw new ConversationClearedError();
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
      for (const call of calls) {
        if (cancel.aborted) throw new ConversationClearedError();
        emit({ type: "tool_call", id: call.id, name: call.name, input: call.input });
        const prepared = await telemetry.toolCall(
          { id: call.id, name: call.name, input: call.input },
          () => prepareToolCall(call.name, call.input, ctx),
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
          emit({ type: "tool_result", id: call.id, name: call.name, isError: false, result });
          emit({ type: "confirmation_required", action: publicAction(action) });
        } else {
          results.push({ type: "tool_result", tool_use_id: call.id, content: toolResultText(prepared.result), ...(prepared.isError && { is_error: true }) });
          emit({ type: "tool_result", id: call.id, name: call.name, isError: prepared.isError, result: prepared.result });
        }
      }
      // All results of one assistant message go back in a single user message.
      history = appendUserContent(history, results);
      await save(history);
    }
    telemetry.markError("max_iterations");
    emit({ type: "error", message: `Stopped after ${MAX_TOOL_ITERATIONS} rounds of tool calls. Ask me to continue if there's more to do.` });
    emit({ type: "done", conversationId: conversation.id, stopReason });
  } catch (err) {
    if (cancel.aborted) throw new ConversationClearedError(); // nothing more to save: it was cleared
    await save(history).catch(() => {});
    throw err;
  }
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
  return withConversationLock(conversation.id, async (cancel) => {
    const blocks: Anthropic.TextBlockParam[] = [
      ...attachments.map((a) => ({ type: "text" as const, text: attachmentMarker(a) })),
      ...(text ? [{ type: "text" as const, text }] : []),
    ];
    if (!blocks.length) throw new Error("A message needs text or an attached file.");
    await markAttachmentsSent(attachments.map((a) => a.id));
    const history = appendUserContent(repairHistory(conversationHistory(conversation)), blocks);
    const isFirst = conversationHistory(conversation).length === 0 && conversation.title === DEFAULT_CONVERSATION_TITLE;
    await runLoop(history, { ...opts, cancel }, isFirst ? { title: titleFromMessage(text || attachments.map((a) => a.name).join(", ")) } : {});
  });
}

export class ActionNotPendingError extends Error {
  constructor() {
    super("This action isn't waiting for a decision (it was already approved, rejected, or doesn't exist).");
    this.name = "ActionNotPendingError";
  }
}

/**
 * The user's decision on a pending action. Approve executes it through the same tool
 * handlers (with the services' validation); reject changes nothing. Either way a note
 * goes into the history and — when a model is available — the assistant reports back.
 */
export async function decideAssistantAction(
  opts: Omit<LoopOptions, "model"> & { model: AssistantModel | null; actionId: string; decision: "approve" | "reject" },
): Promise<void> {
  const { conversation, actionId, decision, ctx, emit } = opts;
  const telemetry = opts.telemetry ?? NOOP_CHAT_TELEMETRY;
  return withConversationLock(conversation.id, async (cancel) => {
    const action = await claimAction(conversation.id, conversation.generation, actionId);
    if (!action) throw new ActionNotPendingError();
    const summary = JSON.parse(action.summary) as ActionSummary;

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
    if (cancel.aborted) throw new ConversationClearedError();
    const finished = await finishAction(action.id, status, status === "rejected" ? undefined : result);
    emit({ type: "action_result", action: publicAction(finished) });

    const history = appendUserContent(repairHistory(conversationHistory(conversation)), [
      { type: "text", text: decisionNote(action.id, summary, decision, result) },
    ]);
    if (!opts.model) {
      telemetry.setMessageCount(history.length);
      await saveConversation(conversation.id, conversation.generation, history);
      emit({ type: "done", conversationId: conversation.id, stopReason: null });
      return;
    }
    await runLoop(history, { ...opts, model: opts.model, cancel });
  });
}
