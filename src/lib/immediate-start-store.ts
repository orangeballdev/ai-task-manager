// "Start immediately" — the database half. See immediate-start.ts for how the mark works.
import { CLAIMABLE_STATUSES, bypassedLimits, tasksSharingRepos, type LimitSnapshot } from "./immediate-start";
import { comparePriorityThenPosition } from "./priority";
import { buildRepoConcurrencyLimits, countTasksPerRepo, isAgentPlanningRun, planningRunIndex, taskRepoScopes, type ConcurrencyTask, type PlanningRunCandidate } from "./repo-concurrency";
import { getSavedRepos } from "./repos";
import { runnableTaskWhere } from "./review-only";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** Every run's first log line, which the hourly start limit counts. */
export const START_LOG_PREFIX = "Starting task:";

/** Tasks to start now: marked, and runnable by the same rules as any other task. */
export function immediateTaskWhere(now: Date, runningIds: string[], workloads?: string[]): Record<string, unknown> {
  return { ...runnableTaskWhere(now, runningIds, workloads), startImmediatelyAt: { not: null } };
}

/**
 * The atomic claim: one conditional update from queued to running, so when two workers (or two
 * polls) go for the same task only one gets it. It also uses up the task's immediate start.
 * `immediate` says whether there was one.
 */
export async function claimTask(db: Db, taskId: string, workerId: string): Promise<{ claimed: boolean; immediate: boolean }> {
  const queued = { id: taskId, status: { in: [...CLAIMABLE_STATUSES] } };
  const data = {
    status: "running", hasConflict: false, conflictMessage: null, workerId, startImmediatelyAt: null,
    // A card hidden on the board shows again once it runs, so its result can't land in In Review unseen.
    hiddenOnBoard: false,
  };
  const marked = await db.task.updateMany({ where: { ...queued, startImmediatelyAt: { not: null } }, data });
  if (marked.count > 0) return { claimed: true, immediate: true };
  const claim = await db.task.updateMany({ where: queued, data });
  return { claimed: claim.count > 0, immediate: false };
}

/** Distinct tasks started in the last hour, for the hourly start limit. */
export async function tasksStartedInLastHour(db: Db, exceptTaskId?: string): Promise<number> {
  const rows = await db.taskLog.findMany({
    where: {
      content: { startsWith: START_LOG_PREFIX },
      level: "system",
      createdAt: { gte: new Date(Date.now() - 3600000) },
      ...(exceptTaskId ? { taskId: { not: exceptTaskId } } : {}),
    },
    select: { taskId: true },
    distinct: ["taskId"],
  });
  return rows.length;
}

async function positiveSetting(db: Db, key: string, fallback: number): Promise<number> {
  const row = await db.setting.findUnique({ where: { key } });
  const n = parseInt(row?.value ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/**
 * The limits a run that just started immediately got past, for its log. `runningIds` are the
 * tasks this worker is running, which is what the global limit counts.
 */
export async function limitsBypassedBy(db: Db, taskId: string, runningIds: string[], now = new Date()): Promise<string[]> {
  type Row = ConcurrencyTask & PlanningRunCandidate & { priority: string; position: number };
  const select = { id: true, agentId: true, outputType: true, labels: true, priority: true, position: true, repos: { select: { url: true } } };
  const task: Row | null = await db.task.findUnique({ where: { id: taskId }, select });
  if (!task) return [];
  const others = runningIds.filter((id) => id !== taskId);
  const [running, cycles, savedRepos, globalLimit, hourlyLimit, started, queued] = await Promise.all([
    db.task.findMany({ where: { status: "running", id: { not: taskId } }, select }) as Promise<Row[]>,
    db.agentCycle.findMany({ where: { status: "planning", taskId: { not: null } }, select: { taskId: true, agentId: true } }),
    getSavedRepos(db),
    positiveSetting(db, "concurrent_tasks", 1),
    positiveSetting(db, "task_throttle_per_hour", 0),
    tasksStartedInLastHour(db, taskId),
    db.task.findMany({ where: { ...runnableTaskWhere(now, [taskId, ...others]), startImmediatelyAt: null }, select: { priority: true, position: true } }) as Promise<Row[]>,
  ]);
  // Agents' planning runs use neither a global nor a repository slot.
  const planning = planningRunIndex(cycles);
  const normal = running.filter((t) => !isAgentPlanningRun(t, planning));
  const exempt = new Set(running.filter((t) => isAgentPlanningRun(t, planning)).map((t) => t.id));
  const perRepo = countTasksPerRepo(normal);
  const limits = buildRepoConcurrencyLimits(savedRepos);
  const snapshot: LimitSnapshot = {
    global: { limit: globalLimit, running: others.filter((id) => !exempt.has(id)).length },
    repos: taskRepoScopes(task).flatMap((scope) => {
      const limit = limits.get(scope);
      return limit === undefined ? [] : [{ scope, limit, running: perRepo.get(scope) ?? 0 }];
    }),
    hourly: { limit: hourlyLimit, started },
    queuedAhead: queued.filter((q) => comparePriorityThenPosition(q, task) < 0).length,
  };
  return bypassedLimits(snapshot);
}

/** Tasks running right now on one of this task's repositories (agents' read-only planning runs aside). */
export async function runningOnSameRepos(db: Db, taskId: string): Promise<{ id: string; title: string }[]> {
  const task = await db.task.findUnique({ where: { id: taskId }, select: { id: true, repos: { select: { url: true } } } });
  if (!task || task.repos.length === 0) return [];
  const [running, cycles] = await Promise.all([
    db.task.findMany({
      where: { status: "running", id: { not: taskId }, repos: { some: {} } },
      select: { id: true, title: true, agentId: true, outputType: true, labels: true, repos: { select: { url: true } } },
      orderBy: { updatedAt: "desc" },
    }),
    db.agentCycle.findMany({ where: { status: "planning", taskId: { not: null } }, select: { taskId: true, agentId: true } }),
  ]);
  const planning = planningRunIndex(cycles);
  return tasksSharingRepos(task, (running as (ConcurrencyTask & PlanningRunCandidate & { title: string })[]).filter((t) => !isAgentPlanningRun(t, planning)))
    .map((t) => ({ id: t.id, title: t.title }));
}
