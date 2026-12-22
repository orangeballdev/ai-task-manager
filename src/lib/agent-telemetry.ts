/**
 * Telemetry of goal-driven agents (src/lib/agents-store.ts), the pure half: which `ctm.agent.*`
 * attributes a run carries, and what an `agent.cycle` span says. Runtime half:
 * src/lib/agent-telemetry-runtime.ts.
 */
import { createHash } from "node:crypto";
import type { Attributes } from "@opentelemetry/api";
import { parseStoredActions } from "./agents";
import type { SpanIds } from "./otel-context";

/** `cycle`: a wake's own work (triage, planning run). `task`: a task the agent owns. */
export type AgentRunKind = "cycle" | "task";

export interface AgentRunRef {
  agentId: string;
  agentName: string;
  /** The cycle the run belongs to or was created by; null for a task the user gave the agent. */
  cycleId: string | null;
  kind: AgentRunKind;
}

/** Attributes for metrics: no cycle id, which would make a new series per wake. */
export function agentMetricAttributes(ref: AgentRunRef): Attributes {
  return { "ctm.agent.id": ref.agentId, "ctm.agent.name": ref.agentName, "ctm.agent.run_kind": ref.kind };
}

export function agentSpanAttributes(ref: AgentRunRef): Attributes {
  return { ...agentMetricAttributes(ref), ...(ref.cycleId ? { "ctm.agent.cycle.id": ref.cycleId } : {}) };
}

/**
 * The trace and span id of a cycle's `agent.cycle` span, derived from the cycle id: the span is
 * only emitted when the cycle ends, but the triage call and planning run before it (perhaps in a
 * worker that has restarted since) are already its children.
 */
export function cycleSpanIds(cycleId: string): SpanIds {
  const hash = createHash("sha256").update(`agent.cycle:${cycleId}`).digest("hex");
  return { traceId: hash.slice(0, 32), spanId: hash.slice(32, 48) };
}

/** The AgentCycle columns the telemetry reads. */
export interface EndedCycle {
  id: string;
  agentId: string;
  trigger: string;
  status: string;
  triageResult: string | null;
  triageModel: string | null;
  triageInputTokens: number | null;
  triageOutputTokens: number | null;
  triageCost: number | null;
  taskId: string | null;
  tier: string | null;
  actions: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCost: number | null;
  error: string | null;
  createdAt: Date;
}

/** How many of each action type (task, proposal, memory, warning, …) the cycle recorded. */
export function cycleActionCounts(actions: string | null): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const a of parseStoredActions(actions)) counts[a.type] = (counts[a.type] ?? 0) + 1;
  return counts;
}

/** Low-cardinality description of how a cycle went, shared by its span and metrics. */
export function cycleOutcomeAttributes(c: EndedCycle): Attributes {
  return {
    "ctm.agent.cycle.trigger": c.trigger,
    "ctm.agent.cycle.outcome": c.status,
    "ctm.agent.cycle.triage": c.triageResult ?? "none",
  };
}

/**
 * Usage is under `ctm.*`, never `gen_ai.usage.*`: the triage call's and the planning run's own
 * spans carry that, and backends would count it twice.
 */
export function cycleSpanAttributes(c: EndedCycle): Attributes {
  const actions = parseStoredActions(c.actions);
  const taskIds = actions.filter((a) => a.type === "task" && a.id).map((a) => a.id!);
  // Without a planning run the triage call is all there was (its totals column lumps in and out).
  const input = c.taskId ? c.inputTokens : c.triageInputTokens;
  const output = c.taskId ? c.outputTokens : c.triageOutputTokens;
  const cost = c.taskId ? c.estimatedCost : c.triageCost;
  return {
    ...cycleOutcomeAttributes(c),
    "ctm.agent.cycle.actions": actions.filter((a) => a.type !== "warning").length,
    ...Object.fromEntries(Object.entries(cycleActionCounts(c.actions)).map(([type, n]) => [`ctm.agent.cycle.actions.${type}`, n])),
    ...(c.triageModel ? { "ctm.agent.cycle.triage_model": c.triageModel } : {}),
    ...(c.taskId ? { "ctm.agent.cycle.planning_task_id": c.taskId } : {}),
    ...(c.tier ? { "ctm.agent.cycle.tier": c.tier } : {}),
    ...(taskIds.length ? { "ctm.agent.cycle.task_ids": taskIds } : {}),
    ...(input != null ? { "ctm.agent.cycle.input_tokens": input } : {}),
    ...(output != null ? { "ctm.agent.cycle.output_tokens": output } : {}),
    ...(cost != null ? { "ctm.ai.cost.usd": cost } : {}),
    ...(c.error ? { "ctm.agent.cycle.error": c.error } : {}),
  };
}

/**
 * What one run added to a cumulative Task column. A task's usage sums over its retries and
 * follow-ups, so a counter must add the difference; a lower value means the column was reset.
 */
export function runDelta(before: number | null | undefined, after: number | null | undefined): number {
  const b = before ?? 0;
  const a = after ?? 0;
  return a >= b ? a - b : a;
}
