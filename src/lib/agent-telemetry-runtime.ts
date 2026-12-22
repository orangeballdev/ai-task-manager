/**
 * Telemetry of goal-driven agents, the runtime half (pure half: src/lib/agent-telemetry.ts):
 * finds the agent and cycle behind a task, puts work in a cycle's trace, and emits the
 * `agent.cycle` span and `ctm.agent.*` metrics when a cycle ends. Never throws.
 */
import { ROOT_CONTEXT, SpanStatusCode, TraceFlags, trace, type Context, type Meter } from "@opentelemetry/api";
import { getMeter, getTracer } from "./otel";
import { startSpanWithIds, withAmbientAttributes } from "./otel-context";
import { CYCLE_TASK_LABEL, parseStoredStringList } from "./agents";
import {
  agentMetricAttributes, agentSpanAttributes, cycleActionCounts, cycleOutcomeAttributes, cycleSpanAttributes, cycleSpanIds,
  type AgentRunRef, type EndedCycle,
} from "./agent-telemetry";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** The agent and cycle a task belongs to, or null when no agent owns it. */
export async function loadAgentRunRef(db: Db, taskId: string): Promise<AgentRunRef | null> {
  try {
    const task = await db.task.findUnique({ where: { id: taskId }, select: { agentId: true, labels: true } });
    if (!task?.agentId) return null;
    const agentId: string = task.agentId;
    const agent = await db.agent.findUnique({ where: { id: agentId }, select: { name: true } });
    if (!agent) return null;
    const isCycle = parseStoredStringList(task.labels).includes(CYCLE_TASK_LABEL);
    return { agentId, agentName: agent.name, kind: isCycle ? "cycle" : "task", cycleId: await cycleIdOf(db, agentId, taskId, isCycle) };
  } catch {
    return null;
  }
}

async function cycleIdOf(db: Db, agentId: string, taskId: string, isCycle: boolean): Promise<string | null> {
  const find = async (where: Record<string, unknown>): Promise<string | null> =>
    (await db.agentCycle.findFirst({ where: { agentId, ...where }, orderBy: { createdAt: "desc" }, select: { id: true } }))?.id ?? null;
  // The run can be picked up just before the cycle row records its id; an agent has only one
  // cycle in flight, so that one made it.
  if (isCycle) return (await find({ taskId })) ?? find({ status: "triaging" });
  // Planned directly, or accepted from a proposal the cycle made.
  const proposal = await db.taskProposal.findFirst({ where: { agentId, taskId }, select: { id: true } });
  return (await find({ actions: { contains: `"${proposal?.id ?? taskId}"` } })) ?? find({ status: "processing" });
}

/** A context inside the cycle's trace, under its (yet to be emitted) `agent.cycle` span. */
export function cycleContext(ref: AgentRunRef & { cycleId: string }): Context {
  const parent = trace.setSpanContext(ROOT_CONTEXT, { ...cycleSpanIds(ref.cycleId), traceFlags: TraceFlags.SAMPLED, isRemote: true });
  return withAmbientAttributes(parent, agentSpanAttributes(ref), agentMetricAttributes(ref));
}

/** Emits a cycle that just reached its final status. Call once per cycle. */
export function recordAgentCycle(cycle: EndedCycle, agentName: string, meter: Meter = getMeter()): void {
  try {
    const ref: AgentRunRef = { agentId: cycle.agentId, agentName, cycleId: cycle.id, kind: "cycle" };
    const startedAt = new Date(cycle.createdAt).getTime();
    const endedAt = Math.max(startedAt, Date.now());
    const span = startSpanWithIds(cycleSpanIds(cycle.id), () => getTracer().startSpan("agent.cycle", {
      root: true,
      startTime: startedAt,
      attributes: { ...agentSpanAttributes(ref), ...cycleSpanAttributes(cycle) },
    }));
    // Blocked is a budget doing its job, not an error.
    if (cycle.status === "failed") span.setStatus({ code: SpanStatusCode.ERROR, message: cycle.error ?? "Cycle failed" });
    span.end(endedAt);

    const who = agentMetricAttributes(ref);
    const attrs = { ...who, ...cycleOutcomeAttributes(cycle) };
    meter.createCounter("ctm.agent.cycles", { description: "Agent cycles that ended, by trigger, triage verdict and outcome" }).add(1, attrs);
    meter.createHistogram("ctm.agent.cycle.duration", { description: "Time from an agent's wake to the end of its cycle", unit: "s" })
      .record((endedAt - startedAt) / 1000, attrs);
    const actions = meter.createCounter("ctm.agent.cycle.actions", { description: "Actions taken by agent cycles, by type" });
    for (const [type, n] of Object.entries(cycleActionCounts(cycle.actions))) actions.add(n, { ...who, "ctm.agent.action.type": type });
    // The planning run is a task, so ctm.ai.tokens / ctm.ai.cost cover it; triage isn't.
    const tokens = meter.createCounter("ctm.agent.triage.tokens", { description: "Tokens used by agents' triage calls", unit: "{token}" });
    if (cycle.triageInputTokens) tokens.add(cycle.triageInputTokens, { ...who, "gen_ai.token.type": "input" });
    if (cycle.triageOutputTokens) tokens.add(cycle.triageOutputTokens, { ...who, "gen_ai.token.type": "output" });
    if (cycle.triageCost) {
      meter.createCounter("ctm.agent.triage.cost", { description: "Estimated spend of agents' triage calls", unit: "USD" }).add(cycle.triageCost, who);
    }
  } catch {
    /* telemetry must never affect the cycle */
  }
}
