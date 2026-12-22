/**
 * Worker-side OpenTelemetry instrumentation (see src/lib/otel.ts for the runtime).
 *
 * `runTask()` has a couple of dozen exit paths, so rather than threading a span
 * through all of them the main loop wraps each run in `traceTaskRun()`: it opens
 * a `task.run` span, and once `runTask()` settles it reads the task row back and
 * records the outcome (status, provider, tokens, cost) on the span and as
 * metrics. Spans are kept in a map by task id so the worker's `log()` helper can
 * correlate each TaskLog line with its task's trace.
 */
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, context, trace, type Attributes, type Context, type Span } from "@opentelemetry/api";
import { emitLog, getMeter, getTracer, onMeterReady, type LogLevel } from "../lib/otel";
import { recordEvaluation, recordGenAiOperation, recordPrompt } from "../lib/gen-ai-otel";
import { textPrompt } from "../lib/prompt-telemetry";
import { agentRunErrorType, agentRunUsage, agentSpanUsage, genAiProviderName, taskOutcomeEvaluation, usageAttributes, type AgentRunOutcome } from "../lib/gen-ai-telemetry";
import { agentMetricAttributes, agentSpanAttributes, cycleSpanIds, runDelta } from "../lib/agent-telemetry";
import { cycleContext, loadAgentRunRef } from "../lib/agent-telemetry-runtime";
import { ambientSpanAttributes, withAmbientAttributes } from "../lib/otel-context";

export { genAiProviderName };

/** Each running task's context: its `task.run` span plus the agent attributes its spans carry. */
const taskContexts = new Map<string, Context>();

function taskSpan(taskId: string): Span | undefined {
  const ctx = taskContexts.get(taskId);
  return ctx && trace.getSpan(ctx);
}

const TASK_LOG_LEVEL: Record<"info" | "error" | "system", LogLevel> = {
  info: "info",
  system: "info",
  error: "error",
};

/**
 * Attribute naming: standard OpenTelemetry semantic conventions where one
 * exists (gen_ai.* for the model/provider/token usage), and a `ctm.` prefix
 * for everything specific to this app, as the conventions recommend for
 * custom attributes.
 *
 * `gen_ai.usage.*` and `gen_ai.request.model` live only on the `invoke_agent`
 * spans (see `withAgentSpan()`), never on `task.run`: GenAI backends count every
 * span that names a model as a model call and sum its tokens, so carrying them
 * on both would double count. `task.run` uses `ctm.task.*` for the same figures.
 */

/** Mirrors a TaskLog line as an OTel log record, correlated with the task's span. */
export function emitTaskLog(taskId: string, content: string, level: "info" | "error" | "system", member?: string | null): void {
  emitLog(content, TASK_LOG_LEVEL[level], {
    "ctm.log.source": "task",
    "ctm.task.id": taskId,
    "ctm.task.log_level": level,
    ...(member ? { "ctm.team.member": member } : {}),
    ...ambientSpanAttributes(taskContexts.get(taskId) ?? ROOT_CONTEXT),
  }, taskSpan(taskId));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaLike = any;

interface FinishedTaskRow {
  status: string;
  title: string;
  provider: string | null;
  model: string | null;
  priority: string | null;
  effort: string | null;
  retryCount: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCost: number | null;
  teamId: string | null;
  workload?: string | null;
  aiProvider: { name: string; type: string } | null;
  _count: { repos: number };
}

type UsageRow = Pick<FinishedTaskRow, "inputTokens" | "outputTokens" | "estimatedCost">;

/**
 * Wraps one `runTask()` call in a `task.run` span and records its outcome. An agent's run is
 * tagged with `ctm.agent.*` on every span: a cycle's planning run joins that cycle's trace, and a
 * task the cycle created keeps its own trace, linked to the cycle's span.
 */
export async function traceTaskRun(prisma: PrismaLike, taskId: string, run: () => Promise<void>): Promise<void> {
  const startedAt = Date.now();
  const agentRun = await loadAgentRunRef(prisma, taskId);
  const cycleId = agentRun?.cycleId ?? null;
  const agentMetrics = agentRun ? agentMetricAttributes(agentRun) : {};
  // The task's usage columns add up over its runs; the counters below need this run's share.
  const usageBefore: UsageRow | null = await Promise.resolve(prisma.task.findUnique({
    where: { id: taskId }, select: { inputTokens: true, outputTokens: true, estimatedCost: true },
  })).catch(() => null);
  const base = !agentRun ? context.active()
    : agentRun.kind === "cycle" && cycleId ? cycleContext({ ...agentRun, cycleId })
    : withAmbientAttributes(context.active(), agentSpanAttributes(agentRun), agentMetrics);
  const span = getTracer().startSpan("task.run", {
    kind: SpanKind.INTERNAL,
    attributes: { "ctm.task.id": taskId },
    ...(agentRun?.kind === "task" && cycleId ? { links: [{ context: { ...cycleSpanIds(cycleId), traceFlags: TraceFlags.SAMPLED, isRemote: true } }] } : {}),
  }, base);
  const taskContext = trace.setSpan(base, span);
  taskContexts.set(taskId, taskContext);
  // Remember where this run lives, so a review that arrives hours later can join its trace.
  if (span.isRecording()) {
    const { traceId, spanId } = span.spanContext();
    prisma.task.update({ where: { id: taskId }, data: { telemetryTraceId: traceId, telemetrySpanId: spanId } }).catch(() => {});
  }
  getMeter().createCounter("ctm.tasks.started", { description: "Task runs started by the worker" }).add(1, agentMetrics);

  let thrown: unknown;
  try {
    await context.with(taskContext, run);
  } catch (err) {
    thrown = err;
  }

  try {
    const row: FinishedTaskRow | null = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        status: true, title: true, provider: true, model: true, priority: true, effort: true,
        retryCount: true, inputTokens: true, outputTokens: true, estimatedCost: true, teamId: true, workload: true,
        aiProvider: { select: { name: true, type: true } },
        _count: { select: { repos: true } },
      },
    });
    const status = thrown ? "failed" : row?.status ?? "unknown";
    const common: Attributes = {
      ...agentMetrics,
      "ctm.task.status": status,
      "gen_ai.provider.name": genAiProviderName(row?.aiProvider?.type ?? row?.provider),
      "ctm.provider.type": row?.aiProvider?.type ?? row?.provider ?? "unknown",
      "ctm.provider.name": row?.aiProvider?.name ?? "unknown",
      "ctm.task.team": !!row?.teamId,
      "ctm.task.workload": row?.workload ?? "coding",
    };
    span.setAttributes({
      ...common,
      "ctm.task.title": row?.title ?? "",
      "ctm.task.priority": row?.priority ?? "normal",
      "ctm.task.retry_count": row?.retryCount ?? 0,
      "ctm.task.repo_count": row?._count.repos ?? 0,
      ...(row?.model ? { "ctm.task.model": row.model } : {}),
      ...(row?.effort ? { "ctm.ai.effort": row.effort } : {}),
      ...(row?.inputTokens != null ? { "ctm.task.input_tokens": row.inputTokens } : {}),
      ...(row?.outputTokens != null ? { "ctm.task.output_tokens": row.outputTokens } : {}),
      ...(row?.estimatedCost != null ? { "ctm.ai.cost.usd": row.estimatedCost } : {}),
    });
    if (thrown || status === "failed") {
      span.setStatus({ code: SpanStatusCode.ERROR, message: thrown instanceof Error ? thrown.message : `Task ${status}` });
      if (thrown instanceof Error) span.recordException(thrown);
    }

    const outcome = taskOutcomeEvaluation(status);
    if (outcome) {
      recordEvaluation(outcome, { taskId, providerType: row?.aiProvider?.type ?? row?.provider, model: row?.model }, span);
    }

    const meter = getMeter();
    meter.createCounter("ctm.tasks.finished", { description: "Task runs that ended, by resulting status" }).add(1, common);
    meter.createHistogram("ctm.task.duration", { description: "Wall-clock time of one task run", unit: "s" })
      .record((Date.now() - startedAt) / 1000, common);
    const tokens = meter.createCounter("ctm.ai.tokens", { description: "Tokens used by task runs", unit: "{token}" });
    const inputTokens = runDelta(usageBefore?.inputTokens, row?.inputTokens);
    const outputTokens = runDelta(usageBefore?.outputTokens, row?.outputTokens);
    const cost = runDelta(usageBefore?.estimatedCost, row?.estimatedCost);
    if (inputTokens) tokens.add(inputTokens, { ...common, "gen_ai.token.type": "input" });
    if (outputTokens) tokens.add(outputTokens, { ...common, "gen_ai.token.type": "output" });
    if (cost) {
      meter.createCounter("ctm.ai.cost", { description: "Estimated spend of task runs", unit: "USD" }).add(cost, common);
    }
  } catch {
    /* telemetry must never affect the task */
  } finally {
    span.end();
    taskContexts.delete(taskId);
  }

  if (thrown) throw thrown;
}

/**
 * Runs `fn` in a child span of the active span — normally the task's `task.run`
 * (or an enclosing child such as `agent.execute`) — falling back to the task's
 * span by id when async context was lost along the way.
 */
export async function withTaskSpan<T>(taskId: string, name: string, attributes: Attributes, fn: () => Promise<T>): Promise<T> {
  const parentContext = trace.getActiveSpan() ? context.active() : taskContexts.get(taskId) ?? context.active();
  const span = getTracer().startSpan(name, { attributes: { "ctm.task.id": taskId, ...attributes } }, parentContext);
  try {
    return await context.with(trace.setSpan(parentContext, span), fn);
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
    if (err instanceof Error) span.recordException(err);
    throw err;
  } finally {
    span.end();
  }
}

export interface AgentSpanInfo {
  /** `gen_ai.agent.name` — the span is named `invoke_agent <agentName>`. */
  agentName: string;
  /** `gen_ai.agent.id`, when the agent has a stable id (the task id for a task's own agent). */
  agentId?: string;
  /** Our provider type (`cli`, `api`, …). */
  providerType: string;
  /** The model the run was asked to use, if known; the provider may report the one that answered. */
  requestModel?: string;
  attributes?: Attributes;
  /** The prompt the agent is started with; recorded only when "Record prompts" is on. */
  prompt?: { system: string; user: string };
}

/**
 * One agent run (a single-agent task, or one team stage) as an `invoke_agent <agent>` span,
 * following the gen_ai semantic conventions: the run's aggregate token usage, the model that
 * answered, finish reason and `error.type` go on the span, plus the `gen_ai.client.*` metrics.
 * The task id is the conversation id, so a task's retries group together.
 */
export async function withAgentSpan<T extends AgentRunOutcome>(taskId: string, info: AgentSpanInfo, fn: () => Promise<T>): Promise<T> {
  const providerName = genAiProviderName(info.providerType);
  return withTaskSpan(taskId, `invoke_agent ${info.agentName.slice(0, 120)}`, {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": info.agentName,
    ...(info.agentId ? { "gen_ai.agent.id": info.agentId } : {}),
    "gen_ai.provider.name": providerName,
    "gen_ai.conversation.id": taskId,
    "ctm.provider.type": info.providerType,
    ...(info.requestModel ? { "gen_ai.request.model": info.requestModel } : {}),
    ...info.attributes,
  }, async () => {
    const startedAt = Date.now();
    if (info.prompt) {
      const { system, user } = info.prompt;
      recordPrompt(() => textPrompt(system, user), trace.getActiveSpan(), {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": info.agentName,
        "gen_ai.provider.name": providerName,
        "gen_ai.conversation.id": taskId,
        "ctm.task.id": taskId,
        ...(info.requestModel ? { "gen_ai.request.model": info.requestModel } : {}),
      });
    }
    const result = await fn();
    const usage = agentRunUsage(result);
    const errorType = agentRunErrorType(result);
    const span = trace.getActiveSpan();
    if (span) {
      // With per-call `chat` spans (Claude CLI) the usage is on those, not here.
      span.setAttributes(usageAttributes(agentSpanUsage(result)));
      // A span must name a model to count as a model call; fall back to the one that answered.
      if (!info.requestModel && usage.responseModel) span.setAttribute("gen_ai.request.model", usage.responseModel);
      if (errorType) {
        span.setAttribute("error.type", errorType);
        span.setStatus({ code: SpanStatusCode.ERROR, message: result.error ?? errorType });
      }
    }
    recordGenAiOperation({
      operation: "invoke_agent",
      providerName,
      requestModel: info.requestModel || usage.responseModel,
      usage,
      errorType,
      durationS: (Date.now() - startedAt) / 1000,
    });
    return result;
  });
}

/**
 * A message the user sent into a running task (injected into the live agent session) is a
 * prompt too: recorded as a `gen_ai.client.inference.operation.details` log event on the
 * task's span when "Record prompts" is on. Not a span attribute — the agent span already
 * holds the run's opening prompt.
 */
export function recordTaskMessagePrompt(taskId: string, content: string): void {
  recordPrompt(() => textPrompt(null, content), trace.getActiveSpan() ?? taskSpan(taskId), {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.conversation.id": taskId,
    "ctm.task.id": taskId,
    "ctm.prompt.source": "task_message",
  }, { spanAttributes: false });
}

/** Marks the current child span as failed without throwing (for results that report failure). */
export function markSpanFailed(message: string, errorType?: string): void {
  const span = trace.getActiveSpan();
  span?.setStatus({ code: SpanStatusCode.ERROR, message });
  if (errorType) span?.setAttribute("error.type", errorType);
}

/** Queue-depth gauges, read from the DB at each metric export. */
export function registerWorkerGauges(prisma: PrismaLike, runningTasks: Set<string>): void {
  onMeterReady((meter) => {
    meter.createObservableGauge("ctm.worker.running_tasks", { description: "Tasks this worker is running right now" })
      .addCallback((result) => result.observe(runningTasks.size));
    meter.createObservableGauge("ctm.tasks.queued", { description: "Tasks waiting to run, by status" })
      .addCallback(async (result) => {
        try {
          const groups: { status: string; _count: { _all: number } }[] = await prisma.task.groupBy({
            by: ["status"],
            where: { isRecurringTemplate: false, status: { in: ["pending", "paused", "throttled"] } },
            _count: { _all: true },
          });
          const counts: Record<string, number> = { pending: 0, paused: 0, throttled: 0 };
          for (const g of groups) counts[g.status] = g._count._all;
          for (const [status, count] of Object.entries(counts)) result.observe(count, { "ctm.task.status": status });
        } catch {
          /* skip this observation */
        }
      });
  });
}
