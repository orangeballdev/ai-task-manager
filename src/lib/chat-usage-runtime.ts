/**
 * Usage tracking for the in-app assistant chat — the I/O half (pure half and the design:
 * src/lib/chat-telemetry.ts). `traceChatTurn()` wraps one turn (a user message or an
 * approve/reject decision) and hands the assistant's loop a `ChatTurnRecorder`, which turns
 * what the loop reports into:
 *
 *  - OTel traces: `invoke_agent assistant` per turn, with a `chat <model>` child per model
 *    call (the only span carrying `gen_ai.usage.*`) and an `execute_tool <tool>` child per
 *    tool call or approved action; all tagged `ctm.source = "chat"`.
 *  - OTel metrics: `ctm.chat.*` (CHAT_METRICS) plus the standard `gen_ai.client.*` ones, all
 *    tagged `ctm.source = "chat"`.
 *  - `LlmGatewayUsage` rows with source "chat" for Analytics → Chat.
 *
 * Everything follows the global OTel settings (a no-op tracer/meter while telemetry is off);
 * the database rows are written regardless. Telemetry and bookkeeping never break a turn:
 * every step is guarded, and a failed write is logged, not thrown.
 */
import { randomUUID } from "crypto";
import { SpanKind, SpanStatusCode, context, trace, type Attributes, type Context, type Meter, type Span, type Tracer } from "@opentelemetry/api";
import { prisma } from "./db";
import { getMeter, getTracer } from "./otel";
import { currentOtelConfig } from "./otel-config";
import { anthropicMessageUsage, type GenAiUsage } from "./gen-ai-telemetry";
import { recordGenAiOperation, recordPrompt } from "./gen-ai-otel";
import { llmCallStorage, type LlmCallUsage } from "./llm-usage-context";
import { redactSecrets } from "./tool-arguments";
import {
  CHAT_METRICS,
  NOOP_CHAT_TELEMETRY,
  chatCallCost,
  chatCallModel,
  chatCommonAttributes,
  chatErrorType,
  chatModelCallSpanAttributes,
  chatToolSpanAttributes,
  chatTurnEndAttributes,
  chatTurnSpanAttributes,
  chatUsageRow,
  type ChatConfirmationOutcome,
  type ChatEvent,
  type ChatModelCallEvent,
  type ChatToolOutcome,
  type ChatTurnMeta,
  type ChatTurnTelemetry,
  type ChatUsageRowData,
} from "./chat-telemetry";

/** Where chat rows go; tests can collect them instead. */
export type ChatUsageSink = (row: ChatUsageRowData) => Promise<unknown>;

const dbSink: ChatUsageSink = (row) => prisma.llmGatewayUsage.create({ data: row });

export interface ChatTelemetryDeps {
  sink?: ChatUsageSink;
  /** Defaults to the app's current tracer / meter (looked up per use: they're swapped on reload). */
  tracer?: () => Tracer;
  meter?: () => Meter;
  /** Defaults to Settings → Observability → "Record chat content" (`otel_chat_content`). */
  recordContent?: () => boolean;
}

/** Longest `gen_ai.tool.call.arguments` value recorded (with "Record chat content" on). */
const MAX_ARGUMENTS_CHARS = 2000;

function chatToolArguments(input: unknown): string | null {
  if (input == null) return null;
  try {
    const text = redactSecrets(typeof input === "string" ? input : JSON.stringify(input));
    return text.length > MAX_ARGUMENTS_CHARS ? `${text.slice(0, MAX_ARGUMENTS_CHARS)}…` : text;
  } catch {
    return null;
  }
}

function guard(fn: () => void): void {
  try {
    fn();
  } catch {
    /* telemetry must never affect the chat */
  }
}

export class ChatTurnRecorder implements ChatTurnTelemetry {
  readonly meta: ChatTurnMeta;
  readonly span: Span;
  private readonly parent: Context;
  private readonly deps: Required<ChatTelemetryDeps>;
  private readonly writes: Promise<unknown>[] = [];
  modelCalls = 0;
  toolCalls = 0;
  messageCount: number | null = null;
  errorType: string | undefined;

  constructor(meta: ChatTurnMeta, deps: ChatTelemetryDeps = {}) {
    this.meta = meta;
    this.deps = {
      sink: deps.sink ?? dbSink,
      tracer: deps.tracer ?? getTracer,
      meter: deps.meter ?? getMeter,
      recordContent: deps.recordContent ?? (() => !!currentOtelConfig()?.chatContent),
    };
    this.span = this.deps.tracer().startSpan(`invoke_agent ${chatTurnSpanAttributes(meta)["gen_ai.agent.name"]}`, {
      kind: SpanKind.INTERNAL,
      attributes: chatTurnSpanAttributes(meta),
    });
    this.parent = trace.setSpan(context.active(), this.span);
  }

  /** The turn's context: code run in it (outbound HTTP, Prisma) nests under the turn span. */
  get context(): Context {
    return this.parent;
  }

  private common(): Attributes {
    return chatCommonAttributes(this.meta);
  }

  private write(event: ChatEvent): void {
    try {
      this.writes.push(
        this.deps.sink(chatUsageRow(this.meta, event)).catch((err: unknown) => {
          console.error("[chat] failed to record usage:", err instanceof Error ? err.message : err);
        }),
      );
    } catch (err) {
      console.error("[chat] failed to record usage:", err instanceof Error ? err.message : err);
    }
  }

  async modelCall<M extends { usage?: unknown; model?: string; stop_reason?: string | null }>(
    messageCount: number,
    call: (onFirstToken: () => void) => Promise<M>,
  ): Promise<M> {
    const startedAt = Date.now();
    let firstTokenAt: number | null = null;
    const onFirstToken = () => {
      if (firstTokenAt == null) firstTokenAt = Date.now();
    };
    const requestModel = chatCallModel(this.meta, {});
    let span: Span | undefined;
    guard(() => {
      span = this.deps.tracer().startSpan(requestModel ? `chat ${requestModel}` : "chat", {
        kind: SpanKind.INTERNAL,
        attributes: { ...this.common(), "gen_ai.operation.name": "chat" },
      }, this.parent);
    });
    this.modelCalls += 1;
    // The model code reports its prompt into this (reportAnthropicPrompt()); recorded only on opt-in.
    const state: LlmCallUsage = { usage: {}, calls: 0 };
    let message: M | undefined;
    let error: unknown;
    try {
      const ctx = span ? trace.setSpan(this.parent, span) : this.parent;
      message = await context.with(ctx, () => llmCallStorage.run(state, () => call(onFirstToken)));
      return message;
    } catch (err) {
      error = err;
      throw err;
    } finally {
      guard(() => {
        const durationMs = Date.now() - startedAt;
        const usage: GenAiUsage = message ? anthropicMessageUsage(message as Parameters<typeof anthropicMessageUsage>[0]) : state.usage;
        const event: ChatModelCallEvent = {
          kind: "model",
          usage,
          durationMs,
          // A reply that arrives whole (gateway connections) has its first token at the end.
          timeToFirstTokenMs: firstTokenAt != null ? firstTokenAt - startedAt : message ? durationMs : null,
          messageCount,
          ...(error ? { errorType: chatErrorType(error) } : {}),
        };
        this.recordModelCall(span, event, requestModel, error, state);
      });
    }
  }

  private recordModelCall(span: Span | undefined, event: ChatModelCallEvent, requestModel: string | null, error: unknown, state: LlmCallUsage): void {
    const { meta } = this;
    const model = chatCallModel(meta, event.usage);
    if (span) {
      span.setAttributes(chatModelCallSpanAttributes(meta, event));
      if (!requestModel && model) span.updateName(`chat ${model}`);
      if (error) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
        if (error instanceof Error) span.recordException(error);
      }
      // Content only on opt-in ("Record chat content", plus "Record prompts" as everywhere).
      if (this.deps.recordContent()) recordPrompt(state.prompt, span, this.common());
      span.end();
    }

    const meter = this.deps.meter();
    const attrs: Attributes = { ...this.common(), ...(model ? { "gen_ai.request.model": model } : {}), ...(event.errorType ? { "error.type": event.errorType } : {}) };
    meter.createCounter(CHAT_METRICS.requests, { description: "Chat model calls" }).add(1, attrs);
    meter.createHistogram(CHAT_METRICS.requestDuration, { description: "Duration of one chat model call", unit: "s" }).record(event.durationMs / 1000, attrs);
    if (event.timeToFirstTokenMs != null && !event.errorType) {
      meter.createHistogram(CHAT_METRICS.timeToFirstToken, { description: "Time until a chat model call's first token", unit: "s" })
        .record(event.timeToFirstTokenMs / 1000, attrs);
    }
    const tokens = meter.createCounter(CHAT_METRICS.tokens, { description: "Tokens used by the chat", unit: "{token}" });
    const u = event.usage;
    for (const [type, n] of [["input", u.inputTokens], ["output", u.outputTokens], ["cache_read", u.cacheReadTokens], ["cache_creation", u.cacheCreationTokens]] as const) {
      if (n) tokens.add(n, { ...attrs, "gen_ai.token.type": type });
    }
    const cost = chatCallCost(meta.provider, model, u);
    if (cost) meter.createCounter(CHAT_METRICS.cost, { description: "Estimated spend of the chat", unit: "USD" }).add(cost, attrs);
    recordGenAiOperation({
      operation: "chat",
      providerName: String(attrs["gen_ai.provider.name"]),
      requestModel: model ?? undefined,
      usage: u,
      errorType: event.errorType,
      durationS: event.durationMs / 1000,
      attributes: { "ctm.source": attrs["ctm.source"] as string },
    }, meter);
    this.write(event);
  }

  async toolCall<T>(
    call: { id?: string; name: string; input?: unknown },
    run: () => Promise<T>,
    classify: (result: T) => { outcome: ChatToolOutcome; errorType?: string; confirmation?: ChatConfirmationOutcome },
  ): Promise<T> {
    const startedAt = Date.now();
    let span: Span | undefined;
    guard(() => {
      const args = this.deps.recordContent() ? chatToolArguments(call.input) : null;
      span = this.deps.tracer().startSpan(`execute_tool ${call.name}`, {
        kind: SpanKind.INTERNAL,
        attributes: {
          ...chatToolSpanAttributes(this.meta, { id: call.id, name: call.name }),
          ...(args ? { "gen_ai.tool.call.arguments": args } : {}),
        },
      }, this.parent);
    });
    this.toolCalls += 1;
    let outcome: { outcome: ChatToolOutcome; errorType?: string; confirmation?: ChatConfirmationOutcome } = { outcome: "error", errorType: "_OTHER" };
    let error: unknown;
    try {
      const result = await context.with(span ? trace.setSpan(this.parent, span) : this.parent, run);
      guard(() => {
        outcome = classify(result);
      });
      return result;
    } catch (err) {
      error = err;
      outcome = { outcome: "error", errorType: chatErrorType(err) };
      throw err;
    } finally {
      guard(() => {
        const durationMs = Date.now() - startedAt;
        if (span) {
          span.setAttributes(chatToolSpanAttributes(this.meta, { id: call.id, name: call.name, ...outcome }));
          if (outcome.outcome === "error") {
            // Content-free: the class of failure, never the tool's output.
            span.setStatus({ code: SpanStatusCode.ERROR, message: outcome.errorType ?? "tool_error" });
            if (error instanceof Error) span.recordException({ name: error.name, message: outcome.errorType ?? "tool_error" });
          }
          span.end();
        }
        const attrs: Attributes = {
          ...this.common(),
          "gen_ai.tool.name": call.name,
          "ctm.chat.tool.outcome": outcome.outcome,
          ...(outcome.errorType ? { "error.type": outcome.errorType } : {}),
        };
        const meter = this.deps.meter();
        meter.createCounter(CHAT_METRICS.toolCalls, { description: "Chat tool calls, by tool and outcome" }).add(1, attrs);
        meter.createHistogram(CHAT_METRICS.toolCallDuration, { description: "Duration of one chat tool call", unit: "s" }).record(durationMs / 1000, attrs);
        this.write({ kind: "tool", toolName: call.name, outcome: outcome.outcome, durationMs, errorType: outcome.errorType });
      });
    }
  }

  confirmation(toolName: string, outcome: ChatConfirmationOutcome, extra: { durationMs?: number; errorType?: string } = {}): void {
    guard(() => {
      const attrs: Attributes = { "gen_ai.tool.name": toolName, "ctm.chat.confirmation.outcome": outcome, ...(extra.errorType ? { "error.type": extra.errorType } : {}) };
      this.span.addEvent("ctm.chat.confirmation", attrs);
      // A decision turn is about one card: its outcome goes on the turn span too.
      if (outcome !== "prepared") this.span.setAttributes({ "gen_ai.tool.name": toolName, "ctm.chat.confirmation.outcome": outcome });
      this.deps.meter()
        .createCounter(CHAT_METRICS.confirmations, { description: "Chat confirmation cards, by tool and outcome (prepared / approved / rejected)" })
        .add(1, { ...this.common(), ...attrs });
      this.write({ kind: "confirmation", toolName, outcome, durationMs: extra.durationMs, errorType: extra.errorType });
    });
  }

  setMessageCount(count: number): void {
    this.messageCount = count;
  }

  markError(errorType: string): void {
    this.errorType ??= errorType;
  }

  /** Ends the turn: span, metrics and its `turn` row. */
  finish(durationMs: number, error?: unknown): void {
    guard(() => {
      const errorType = error ? chatErrorType(error) : this.errorType;
      this.span.setAttributes(chatTurnEndAttributes({ messageCount: this.messageCount, modelCalls: this.modelCalls, toolCalls: this.toolCalls, errorType }));
      if (errorType) {
        this.span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : errorType });
        if (error instanceof Error) this.span.recordException(error);
      }
      this.span.end();
      const attrs: Attributes = { ...this.common(), "ctm.chat.turn.kind": this.meta.turnKind, ...(errorType ? { "error.type": errorType } : {}) };
      const meter = this.deps.meter();
      meter.createCounter(CHAT_METRICS.turns, { description: "Chat turns (user messages and approve/reject decisions)" }).add(1, attrs);
      meter.createHistogram(CHAT_METRICS.turnDuration, { description: "Duration of one chat turn", unit: "s" }).record(durationMs / 1000, attrs);
      if (errorType) meter.createCounter(CHAT_METRICS.errors, { description: "Chat turns that ended with an error, by error.type" }).add(1, attrs);
      this.write({ kind: "turn", durationMs, messageCount: this.messageCount, errorType });
    });
  }

  /** Waits for this turn's rows to be written (never rejects). */
  async flush(): Promise<void> {
    await Promise.allSettled(this.writes);
  }
}

export interface ChatTurnInfo extends Omit<ChatTurnMeta, "turnId"> {
  turnId?: string;
}

/**
 * Runs one chat turn under its `invoke_agent assistant` span, giving `fn` the recorder the
 * assistant's loop reports to. Errors are recorded and re-thrown; the turn's rows are
 * written before this resolves.
 */
export async function traceChatTurn<T>(info: ChatTurnInfo, fn: (telemetry: ChatTurnTelemetry) => Promise<T>, deps: ChatTelemetryDeps = {}): Promise<T> {
  let recorder: ChatTurnRecorder | null = null;
  try {
    recorder = new ChatTurnRecorder({ ...info, turnId: info.turnId ?? randomUUID() }, deps);
  } catch {
    /* telemetry must never affect the chat */
  }
  if (!recorder) return fn(NOOP_CHAT_TELEMETRY);
  const startedAt = Date.now();
  const rec = recorder;
  let error: unknown;
  try {
    return await context.with(rec.context, () => fn(rec));
  } catch (err) {
    error = err;
    throw err;
  } finally {
    rec.finish(Date.now() - startedAt, error);
    await rec.flush();
  }
}
