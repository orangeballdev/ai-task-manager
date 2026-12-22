/**
 * Per-repository concurrency limits.
 *
 * The global `concurrent_tasks` setting caps how many tasks the worker runs at
 * once across the whole system. That's not always enough: some repos care about
 * state (a shared dev database, migrations, a single deploy target) or simply
 * produce conflicting branches when two agents touch them at the same time.
 *
 * A saved repo can therefore carry a `maxConcurrentTasks` cap (see
 * {@link SavedRepo} in src/lib/repos.ts). The worker consults it every poll
 * cycle: a task is only started if **every** repo it touches still has a free
 * slot. Tasks are never re-ordered or blocked as a group — a task held back by
 * a busy repo is simply skipped, and the next eligible task (for a different
 * repo) takes the slot. That keeps one serialized repo from stalling the queue.
 *
 * Repo identity is matched on the normalized scope (see normalizeScope in
 * src/lib/git-urls.ts) so `git@github.com:acme/foo.git` and
 * `https://github.com/acme/foo` count against the same limit.
 *
 * An agent's planning run (see {@link isAgentPlanningRun}) is exempt from both
 * limits: it only reads its repos and never commits, so it neither waits for a
 * slot nor takes one away from normal tasks. Every other reason to wait (a
 * schedule, a retry time, a dependency, rate limits, provider caps, budgets)
 * still applies to it.
 *
 * Kept free of DB/Prisma imports so the worker's scheduling decisions stay
 * unit-testable in isolation.
 */

import { isInternalPlanningRun } from "./approval-rules";
import { normalizeScope } from "./git-urls";

/**
 * Statuses of a task that is waiting on a human (a team stage to approve, a tool
 * request to decide) rather than running. Such a task holds neither a global worker
 * slot nor a per-repo slot, so other queued work — including for the same repo —
 * runs while it waits; approving re-queues it like any other pending task.
 */
export const PARKED_TASK_STATUSES = ["awaiting_approval"] as const;

/** Minimal shape of a task for limit purposes: its id and the repos it touches. */
export interface ConcurrencyTask {
  id: string;
  repos: { url: string }[];
}

export interface RepoConcurrencyBlock<T> {
  task: T;
  /** Normalized scope of the repo that's at its limit. */
  scope: string;
  /** The repo's configured limit. */
  limit: number;
  /** How many tasks are currently occupying that repo. */
  running: number;
}

export interface RepoConcurrencySelection<T> {
  /** Tasks that can start now, in the order they were offered. */
  selected: T[];
  /** Tasks skipped because one of their repos is already at its limit. */
  blocked: RepoConcurrencyBlock<T>[];
}

/** The fields that tell an agent's planning run apart from any other task. */
export interface PlanningRunCandidate {
  id: string;
  agentId?: string | null;
  outputType?: string | null;
  labels?: string | null;
}

/**
 * `planning run task id -> agent id` for the agent cycles currently in their
 * planning stage (AgentCycle rows with status "planning"). An agent can only
 * have one cycle in flight (wakeAgent refuses a second), so this holds at most
 * one task per agent.
 */
export function planningRunIndex(cycles: { taskId: string | null; agentId: string }[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const c of cycles) if (c?.taskId && c.agentId) index.set(c.taskId, c.agentId);
  return index;
}

/**
 * Whether a task is an agent's read-only planning run (created by
 * processQueuedCycle in src/lib/agents-store.ts), which is exempt from the
 * global and per-repo concurrency limits.
 *
 * The "agent-cycle" label alone isn't enough — anyone can put it on a task — so
 * the task must also be a "result" task owned by an agent, and that agent's
 * in-flight cycle must name it as its planning run. Tasks an agent creates, and
 * other read-only "result" tasks, are normal tasks.
 */
export function isAgentPlanningRun(task: PlanningRunCandidate, planningRuns: Map<string, string>): boolean {
  if (!task.agentId || task.outputType !== "result") return false;
  if (!isInternalPlanningRun(task.labels)) return false;
  return planningRuns.get(task.id) === task.agentId;
}

/**
 * Free global slots for normal tasks: the `concurrent_tasks` limit minus the
 * tasks this worker is running, not counting exempt planning runs.
 */
export function availableTaskSlots(concurrentLimit: number, runningIds: Iterable<string>, exemptIds: Set<string>): number {
  let used = 0;
  for (const id of runningIds) if (!exemptIds.has(id)) used++;
  return concurrentLimit - used;
}

/** Distinct normalized repo scopes a task touches (a task can span repos). */
export function taskRepoScopes(task: ConcurrencyTask): string[] {
  const scopes = new Set<string>();
  for (const repo of task.repos ?? []) {
    if (!repo?.url) continue;
    scopes.add(normalizeScope(repo.url));
  }
  return Array.from(scopes);
}

/**
 * Build a `normalized scope -> limit` map from saved repo presets. Repos with
 * no cap are omitted entirely, so a missing key means "unlimited".
 *
 * If two presets normalize to the same scope (e.g. the SSH and HTTPS URLs of
 * one repo were both saved), the strictest limit wins — the user asked for at
 * most N somewhere, and honouring the looser one would break that promise.
 */
export function buildRepoConcurrencyLimits(
  repos: { url: string; maxConcurrentTasks?: number }[],
): Map<string, number> {
  const limits = new Map<string, number>();
  for (const repo of repos) {
    const limit = repo?.maxConcurrentTasks;
    if (!repo?.url || typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) continue;
    const scope = normalizeScope(repo.url);
    const existing = limits.get(scope);
    limits.set(scope, existing === undefined ? Math.floor(limit) : Math.min(existing, Math.floor(limit)));
  }
  return limits;
}

/**
 * Count how many of the given (in-flight) tasks occupy each repo scope. A task
 * spanning several repos counts once against each of them.
 */
export function countTasksPerRepo(tasks: ConcurrencyTask[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    for (const scope of taskRepoScopes(task)) {
      counts.set(scope, (counts.get(scope) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Pick which of `candidates` (already ordered by priority/position) may start,
 * respecting both the number of free global slots and each repo's own limit.
 *
 * Candidates beyond `availableSlots` are neither selected nor reported as
 * blocked — they're just next in line, which is normal queueing rather than
 * something the user configured.
 *
 * Candidates for which `isExempt` returns true (agent planning runs) are always
 * selected: they don't need a global slot or a repo slot, and they don't use
 * one up for the candidates after them.
 */
export function selectTasksWithinRepoLimits<T extends ConcurrencyTask>(
  candidates: T[],
  options: {
    limits: Map<string, number>;
    /** Scope -> number of tasks already running against it. */
    running: Map<string, number>;
    availableSlots: number;
    /** Tasks that ignore both limits (see isAgentPlanningRun). */
    isExempt?: (task: T) => boolean;
  },
): RepoConcurrencySelection<T> {
  const { limits, running, availableSlots, isExempt } = options;
  const selected: T[] = [];
  const blocked: RepoConcurrencyBlock<T>[] = [];
  let used = 0;

  // Local tally so tasks picked earlier in this same pass count against the
  // limit for the ones considered after them.
  const counts = new Map(running);

  for (const task of candidates) {
    if (isExempt?.(task)) {
      selected.push(task);
      continue;
    }
    // Keep scanning once the slots are full: an exempt task further down still starts.
    if (used >= availableSlots) continue;
    const scopes = taskRepoScopes(task);

    let blocker: { scope: string; limit: number; running: number } | undefined;
    for (const scope of scopes) {
      const limit = limits.get(scope);
      if (limit === undefined) continue;
      const inUse = counts.get(scope) ?? 0;
      if (inUse >= limit) {
        blocker = { scope, limit, running: inUse };
        break;
      }
    }

    if (blocker) {
      blocked.push({ task, ...blocker });
      continue;
    }

    selected.push(task);
    used++;
    for (const scope of scopes) counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }

  return { selected, blocked };
}

/** Human-readable reason a task is waiting, for logs and the task timeline. */
export function repoLimitWaitMessage(block: RepoConcurrencyBlock<unknown>): string {
  return `Waiting for a free slot on ${block.scope}: it allows ${block.limit} concurrent task${
    block.limit === 1 ? "" : "s"
  } and ${block.running} ${block.running === 1 ? "is" : "are"} already running.`;
}
