/**
 * "Start immediately" — the pure half (unit-tested). The database half is
 * immediate-start-store.ts; startTask(id, { immediate: true }) in task-actions.ts is the only way in.
 *
 * `Task.startImmediatelyAt` marks a queued task whose next run skips the queue: the worker
 * starts it without looking at the global limit, the per-repo caps, the hourly start limit,
 * priority or queue order. startTask() has already cleared its schedule and retry backoff.
 *
 * The mark is good for one run. The claim clears it, and so does anything that cancels the
 * task or queues it some other way, so a later retry or follow-up waits its turn.
 *
 * It says nothing about safeguards. Approval gates, budgets, disabled or rate-limited providers
 * and unfinished dependencies are checked exactly as for any other run. A run held up by one of
 * those before the claim keeps the mark, and starts as soon as the hold lifts.
 */
import { taskRepoScopes, type ConcurrencyTask } from "./repo-concurrency";

/** Statuses of a task the worker may claim. */
export const CLAIMABLE_STATUSES = ["pending", "paused", "throttled"] as const;

/** Statuses that satisfy a dependency (same rule as runnableTaskWhere()). */
const FINISHED_DEPENDENCY_STATUSES = new Set(["completed", "no_changes"]);

export function isDependencyFinished(status: string | null | undefined): boolean {
  return FINISHED_DEPENDENCY_STATUSES.has(status ?? "");
}

/** Updating any of these re-queues, parks, cancels or reschedules a task, which ends a pending immediate start. */
const QUEUEING_FIELDS = ["status", "isEnabled", "scheduledFor", "nextRetryAt", "dependsOnTaskId"] as const;

/** `{ startImmediatelyAt: null }` when `data` changes how a task is queued, else nothing to add. */
export function clearsImmediateStart(data: Record<string, unknown>): { startImmediatelyAt?: null } {
  return QUEUEING_FIELDS.some((f) => data[f] !== undefined) ? { startImmediatelyAt: null } : {};
}

/** What was holding a task back before it was told to start immediately, in words. */
export function waitsCleared(
  task: { status: string; isEnabled: boolean; scheduledFor: Date | null; nextRetryAt: Date | null },
  now: Date,
): string[] {
  const waits: string[] = [];
  if (!task.isEnabled) waits.push("the backlog");
  if (task.scheduledFor && task.scheduledFor > now) waits.push(`its schedule (${task.scheduledFor.toISOString()})`);
  if (task.nextRetryAt && task.nextRetryAt > now) waits.push(`its retry wait (until ${task.nextRetryAt.toISOString()})`);
  return waits;
}

export function immediateRequestMessage(waits: string[]): string {
  return `Asked to start immediately, ahead of the queue.${waits.length > 0 ? ` Skipped: ${waits.join(", ")}.` : ""}`;
}

/** How things stood when an immediate run was claimed. `running` never counts the run itself. */
export interface LimitSnapshot {
  global: { limit: number; running: number };
  /** Capped repositories the task uses. */
  repos: { scope: string; limit: number; running: number }[];
  /** The hourly start limit (0 = off) and the starts counted against it. */
  hourly: { limit: number; started: number };
  /** Queued tasks that would have been picked up first. */
  queuedAhead: number;
}

/** The limits that would have held the run back, in words. Empty: it would have started anyway. */
export function bypassedLimits(s: LimitSnapshot): string[] {
  const out: string[] = [];
  if (s.global.running >= s.global.limit) out.push(`the global limit (${s.global.running} running, ${s.global.limit} allowed)`);
  for (const r of s.repos) {
    if (r.running >= r.limit) out.push(`the limit for ${r.scope} (${r.running} running, ${r.limit} allowed)`);
  }
  if (s.hourly.limit > 0 && s.hourly.started >= s.hourly.limit) {
    out.push(`the hourly start limit (${s.hourly.started} started, ${s.hourly.limit} allowed)`);
  }
  if (s.queuedAhead > 0) out.push(`the queue (${s.queuedAhead} task${s.queuedAhead === 1 ? "" : "s"} ahead)`);
  return out;
}

export function immediateStartMessage(bypassed: string[]): string {
  return bypassed.length > 0
    ? `Started immediately. Limits bypassed: ${bypassed.join(", ")}.`
    : "Started immediately. No limit was holding it back.";
}

/** The tasks that touch at least one of the same repositories as `task`. */
export function tasksSharingRepos<T extends ConcurrencyTask>(task: ConcurrencyTask, others: T[]): T[] {
  const scopes = new Set(taskRepoScopes(task));
  if (scopes.size === 0) return [];
  return others.filter((o) => o.id !== task.id && taskRepoScopes(o).some((s) => scopes.has(s)));
}
