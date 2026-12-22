/**
 * What an agent keeps of its deleted tasks (AgentTaskRecord): each one's usage, so deleting tasks
 * never frees up budget, and a short outcome, so the agent doesn't repeat finished work. A task is
 * either live or a record, never both — the record is written in the transaction that deletes it
 * (task-delete-store.ts) — so nothing is counted twice. Pure; the DB half is task-delete-store.ts.
 */
import { CYCLE_TASK_LABEL, parseStoredStringList } from "./agents";
import { allPrsMerged } from "./agent-self-review";
import { budgetTokensOf } from "./token-budget";

const DAY_MS = 86_400_000;
/** Records are forgotten this long after their task last changed. */
export const HISTORY_MAX_AGE_DAYS = 90;
/** And at most this many are kept per agent, newest first. */
export const HISTORY_MAX_RECORDS = 200;
export const HISTORY_RESULT_MAX = 300;
/** The weekly budget sums records by the task's creation date, so younger ones always stay. */
const WEEKLY_HOLD_MS = 8 * DAY_MS;

export interface AgentTaskRow {
  id: string;
  agentId: string | null;
  labels: string | null;
  title: string;
  status: string;
  reviewStatus: string | null;
  prUrl: string | null;
  prUrls: string | null;
  changeRequestCount: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens: number | null;
  estimatedCost: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export function isCycleTask(labels: string | null | undefined): boolean {
  return parseStoredStringList(labels ?? null).includes(CYCLE_TASK_LABEL);
}

export function recordOfTask(t: AgentTaskRow & { agentId: string }, result: string | null) {
  const line = result?.replace(/\s+/g, " ").trim() ?? "";
  return {
    taskId: t.id,
    agentId: t.agentId,
    isCycle: isCycleTask(t.labels),
    title: t.title.slice(0, 200),
    status: t.status,
    reviewStatus: t.reviewStatus,
    result: line ? line.slice(0, HISTORY_RESULT_MAX) : null,
    prUrl: t.prUrl,
    prMerged: allPrsMerged(t.prUrls),
    changeRequestCount: t.changeRequestCount ?? 0,
    inputTokens: t.inputTokens ?? 0,
    outputTokens: t.outputTokens ?? 0,
    cacheCreationTokens: t.cacheCreationTokens ?? 0,
    estimatedCost: t.estimatedCost ?? 0,
    taskCreatedAt: t.createdAt,
    taskUpdatedAt: t.updatedAt,
  };
}

export interface PrunableRecord {
  taskId: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  estimatedCost: number;
  taskCreatedAt: Date;
  taskUpdatedAt: Date;
}

/** Which of ONE agent's records to forget, and the usage to carry over to its running total. */
export function planHistoryPrune(records: readonly PrunableRecord[], now: Date): { taskIds: string[]; tokens: number; cost: number } {
  const newest = [...records].sort((a, b) => b.taskUpdatedAt.getTime() - a.taskUpdatedAt.getTime());
  const cutoff = now.getTime() - HISTORY_MAX_AGE_DAYS * DAY_MS;
  const gone = newest.filter((r, i) =>
    (i >= HISTORY_MAX_RECORDS || r.taskUpdatedAt.getTime() < cutoff) && r.taskCreatedAt.getTime() < now.getTime() - WEEKLY_HOLD_MS);
  return {
    taskIds: gone.map((r) => r.taskId),
    tokens: gone.reduce((n, r) => n + budgetTokensOf(r), 0),
    cost: gone.reduce((n, r) => n + r.estimatedCost, 0),
  };
}
