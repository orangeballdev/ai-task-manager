/**
 * Spans rebuilt from an agent CLI's event stream, for work that happens inside the CLI process
 * (gen_ai semantic conventions):
 *
 *  - `execute_tool <tool>` for each tool call: opens at the `tool_use` event and closes at the
 *    matching `tool_result`, so its duration is how long the tool took to run.
 *  - `chat <model>` for each model call (one assistant message): carries that call's own token
 *    usage, so a run's calls, their timing and their cost are visible one by one. A call starts
 *    when its request goes out — the run's start, or the tool results the previous call was
 *    waiting for — and ends at its last streamed event. Usage the stream never shows
 *    (background housekeeping calls, which only appear in the final `modelUsage`) is reported
 *    by `backgroundUsage()` as one extra `chat` span per model, so the spans add up to the run.
 *
 * Spans are parented to the context active when the tracker was created — the agent's
 * `invoke_agent` span — since stream callbacks can't be relied on to carry it. Uses the
 * API's global (delegating) tracer, so providers need no SDK import.
 */
import { SpanStatusCode, context, trace, type Attributes, type Context, type Span } from "@opentelemetry/api";
import { describeToolError } from "../tool-error";
import { toolCallArguments } from "../tool-arguments";
import { currentOtelConfig } from "../otel-config";
import { usageAttributes } from "../gen-ai-telemetry";

/** Token usage of one model call, in our field names (see token-cost.ts). */
export interface CallUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

/** The model id the CLI reports for messages it makes up itself (errors, interruptions) — not a model call. */
const SYNTHETIC_MODEL = "<synthetic>";

interface OpenTurn {
  id: string;
  span: Span;
  model: string;
  usage: CallUsage;
  stopReason?: string;
  lastAt: number;
}

const MCP_TOOL = /^mcp__(.+?)__(.+)$/;

export class ToolSpanTracker {
  private readonly open = new Map<string, Span>();
  private readonly parent: Context = context.active();
  /** The call in progress per thread: the main conversation, or a subagent (its parent tool call id). */
  private readonly turns = new Map<string, OpenTurn>();
  /** When each thread's next request went out. */
  private readonly turnStartedAt = new Map<string, number>();
  /** Usage already reported on `chat` spans, per model, so the remainder can be found. */
  private readonly reported = new Map<string, CallUsage>();
  /** How many `chat` spans were emitted. */
  callCount = 0;

  constructor(private readonly opts: { conversationId?: string; providerName?: string; now?: () => number } = {}) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private callAttributes(model: string): Attributes {
    return {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": this.opts.providerName ?? "anthropic",
      "gen_ai.request.model": model,
      ...(this.opts.conversationId ? { "gen_ai.conversation.id": this.opts.conversationId } : {}),
    };
  }

  /**
   * An assistant event. The CLI sends one per content block, each repeating the message's usage
   * so far, so events with the same message id update one span (usage only ever grows).
   */
  modelTurn(messageId: string | undefined, model: string | undefined, usage: CallUsage | undefined, opts: { thread?: string | null; stopReason?: string | null } = {}): void {
    if (!messageId || !model || model === SYNTHETIC_MODEL || !usage) return;
    const thread = opts.thread ?? "main";
    try {
      const at = this.now();
      const current = this.turns.get(thread);
      if (current && current.id === messageId) {
        current.usage = maxUsage(current.usage, usage);
        if (opts.stopReason) current.stopReason = opts.stopReason;
        current.lastAt = at;
        return;
      }
      if (current) this.closeTurn(thread);
      const startedAt = this.turnStartedAt.get(thread) ?? at;
      const span = trace.getTracer("claude-task-manager").startSpan(`chat ${model}`, {
        startTime: startedAt,
        attributes: {
          ...this.callAttributes(model),
          ...(thread !== "main" ? { "ctm.llm.subagent": true } : {}),
        },
      }, this.parent);
      this.turns.set(thread, { id: messageId, span, model, usage: { ...usage }, stopReason: opts.stopReason ?? undefined, lastAt: at });
    } catch {
      /* telemetry must never affect the run */
    }
  }

  /** Tool results (or a user message) went back to the model: the thread's next request starts now. */
  turnInput(thread?: string | null): void {
    const key = thread ?? "main";
    this.closeTurn(key);
    this.turnStartedAt.set(key, this.now());
  }

  private closeTurn(thread: string): void {
    const turn = this.turns.get(thread);
    if (!turn) return;
    this.turns.delete(thread);
    try {
      turn.span.setAttributes(usageAttributes({
        ...turn.usage,
        responseModel: turn.model,
        finishReasons: turn.stopReason ? [turn.stopReason] : undefined,
      }));
      const sum = this.reported.get(turn.model) ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
      this.reported.set(turn.model, addUsage(sum, turn.usage));
      this.callCount++;
    } catch {
      /* telemetry must never affect the run */
    }
    turn.span.end(turn.lastAt);
  }

  /**
   * The run's complete per-model usage (the CLI's final `modelUsage`): whatever the streamed
   * calls didn't account for goes on one `chat <model>` span per model, marked as background.
   */
  backgroundUsage(totals: Record<string, CallUsage>): void {
    for (const thread of [...this.turns.keys()]) this.closeTurn(thread);
    for (const [model, total] of Object.entries(totals)) {
      const seen = this.reported.get(model) ?? findReported(this.reported, model);
      const rest: CallUsage = {
        inputTokens: Math.max(0, total.inputTokens - (seen?.inputTokens ?? 0)),
        outputTokens: Math.max(0, total.outputTokens - (seen?.outputTokens ?? 0)),
        cacheReadTokens: Math.max(0, (total.cacheReadTokens ?? 0) - (seen?.cacheReadTokens ?? 0)),
        cacheCreationTokens: Math.max(0, (total.cacheCreationTokens ?? 0) - (seen?.cacheCreationTokens ?? 0)),
      };
      if (!rest.inputTokens && !rest.outputTokens && !rest.cacheReadTokens && !rest.cacheCreationTokens) continue;
      try {
        const at = this.now();
        const span = trace.getTracer("claude-task-manager").startSpan(`chat ${model}`, {
          startTime: at,
          attributes: { ...this.callAttributes(model), "ctm.llm.background": true },
        }, this.parent);
        span.setAttributes(usageAttributes({ ...rest, responseModel: model }));
        span.end(at);
        this.reported.set(model, addUsage(seen ?? { inputTokens: 0, outputTokens: 0 }, rest));
        this.callCount++;
      } catch {
        /* telemetry must never affect the run */
      }
    }
  }

  /**
   * A tool call started (`tool_use` block). `input` is recorded only when "Record tool call
   * arguments" is on, and then only as the redacted summary from `toolCallArguments()`.
   */
  start(callId: string | undefined, toolName: string, input?: unknown): void {
    if (!callId || this.open.has(callId)) return;
    try {
      const mcp = MCP_TOOL.exec(toolName);
      const args = currentOtelConfig()?.toolArguments ? toolCallArguments(toolName, input) : null;
      const span = trace.getTracer("claude-task-manager").startSpan(`execute_tool ${toolName}`, {
        attributes: {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": toolName,
          "gen_ai.tool.call.id": callId,
          // MCP server tools are extensions; the CLI's built-ins (Bash, Edit, …) are functions.
          "gen_ai.tool.type": mcp ? "extension" : "function",
          ...(mcp ? { "ctm.tool.mcp_server": mcp[1] } : {}),
          ...(args ? { "gen_ai.tool.call.arguments": args } : {}),
        },
      }, this.parent);
      this.open.set(callId, span);
    } catch {
      /* telemetry must never affect the run */
    }
  }

  /**
   * The tool call's result arrived (`tool_result` block). `content` is only used to derive a
   * content-free status message (see `describeToolError`); it is never recorded.
   */
  end(callId: string | undefined, isError?: boolean, content?: unknown): void {
    const span = callId ? this.open.get(callId) : undefined;
    if (!span) return;
    this.open.delete(callId!);
    try {
      if (isError) {
        const { message, exitCode, failed } = describeToolError(content);
        if (exitCode !== undefined) span.setAttribute("process.exit.code", exitCode);
        // A plain non-zero exit keeps an unset status: see ToolErrorDescription.failed.
        if (failed) {
          span.setStatus({ code: SpanStatusCode.ERROR, message });
          span.setAttribute("error.type", "tool_error");
        }
      }
    } catch {
      /* telemetry must never affect the run */
    }
    span.end();
  }

  /** Closes calls still open when the run ended (killed, timed out, budget hit). */
  endAll(): void {
    for (const thread of [...this.turns.keys()]) this.closeTurn(thread);
    for (const span of this.open.values()) {
      span.setAttribute("ctm.tool.unfinished", true);
      span.end();
    }
    this.open.clear();
  }
}

function maxUsage(a: CallUsage, b: CallUsage): CallUsage {
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheReadTokens: Math.max(a.cacheReadTokens ?? 0, b.cacheReadTokens ?? 0),
    cacheCreationTokens: Math.max(a.cacheCreationTokens ?? 0, b.cacheCreationTokens ?? 0),
  };
}

function addUsage(a: CallUsage, b: CallUsage): CallUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0),
    cacheCreationTokens: (a.cacheCreationTokens ?? 0) + (b.cacheCreationTokens ?? 0),
  };
}

/** `modelUsage` keys can carry a suffix the stream's model ids don't (e.g. `claude-opus-5-5[1m]`). */
function findReported(reported: Map<string, CallUsage>, model: string): CallUsage | undefined {
  for (const [key, usage] of reported) {
    if (model.startsWith(key) || key.startsWith(model)) return usage;
  }
  return undefined;
}
