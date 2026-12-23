import { isInternalPlanningRun } from "./approval-rules";
import { parsePRUrls } from "./git-urls";
import { hasOpenFlag, type RunFlagLevel } from "./run-flags";
import { isInstallingTools, type Task } from "./types";

export type ColumnKey = "todo" | "in_progress" | "in_review" | "done";

/** True when the task has at least one PR/MR attached that pr-sync hasn't confirmed merged. */
function hasOpenPR(task: Pick<Task, "prUrl" | "prUrls">): boolean {
  return Boolean(task.prUrl) || Object.keys(parsePRUrls(task.prUrls)).length > 0;
}

/**
 * Derives the Kanban column a task belongs on from its worker-owned `status` and the
 * one piece of board state this app owns, `reviewStatus` (see the "Only the In Review
 * <-> Done transition is user-editable" note in KanbanBoard.tsx).
 */
/**
 * A `no_changes` task with no open PR has nothing to review: its most recent run made
 * no diff and there's no PR waiting on a human. Such a task never belongs in In Review —
 * not even when a stale `reviewStatus: "in_review"` survives from an earlier run that
 * did make changes (retries keep reviewStatus), or when someone tries to reopen it.
 */
export function hasNothingToReview(task: Pick<Task, "status" | "prUrl" | "prUrls"> & { flagLevel?: string | null }): boolean {
  // A run that flagged its result for the user (src/lib/run-flags.ts) has something to look at.
  return task.status === "no_changes" && !hasOpenPR(task) && !hasOpenFlag(task);
}

/**
 * Statuses that mean the task has been sent back to the worker (a follow-up message,
 * a re-run, a change request, …). `reviewStatus` describes the *previous* run's
 * review, so it must not keep such a card in In Review or Done.
 */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["pending", "running", "paused", "throttled"]);

export function columnFor(task: Task): ColumnKey | null {
  // A task that is queued or running again belongs in To Do / In Progress even if its
  // earlier run had been put In Review or Done — e.g. a follow-up message sent to a
  // task in review that's now waiting on a throttled provider.
  if (ACTIVE_STATUSES.has(task.status)) {
    return task.status === "running" || task.status === "paused" ? "in_progress" : "todo";
  }
  if (task.reviewStatus === "done") return "done";
  // A finished run that flagged its result for the user stays In Review until the flag is dealt
  // with — even a no_changes run, which would otherwise go straight to Done below. Marking it
  // done (reviewStatus "done", above) resolves the flag too (resolveTaskRunFlags()).
  if (hasOpenFlag(task)) return "in_review";
  // No-change runs with no open PR go straight to Done and stay there — this has to be
  // checked before the manual reviewStatus override below, otherwise a retried task
  // whose earlier run was put In Review keeps showing up there with nothing to review.
  if (hasNothingToReview(task)) return "done";
  // A user dragging a Done card back into In Review (reopening it) must win even when the
  // status-based rules below would otherwise send it back to Done.
  if (task.reviewStatus === "in_review") return "in_review";
  // For a "Review PR" self-review re-run (see review-pr route) that finds nothing to
  // change, the task's *existing* PR is still open and unreviewed by a human — that
  // "no changes requested" outcome must land back in In Review, not Done, since the PR
  // itself hasn't been merged/closed yet. (No-PR no_changes tasks are handled above.)
  if (task.status === "no_changes") return "in_review";
  if (task.status === "completed") return "in_review";
  if (task.status === "running" || task.status === "paused") return "in_progress";
  // A task waiting for a human (a team stage to approve, or a tool request) isn't
  // running: it holds no worker slot and no per-repo slot, so it goes back to To Do
  // while other queued work runs. Approving re-queues it (see isAwaitingApproval()).
  // Throttled tasks sit in To Do so they can be dragged to In Progress to resume.
  // Failed/killed/timedout also stay visible in To Do for re-running.
  return "todo";
}

/**
 * True when the task is parked waiting for a human decision (team stage approval or a
 * tool request). It sits in To Do but can't simply be run: re-queueing it by hand
 * would skip the decision, so the board sends the user to the task page instead.
 */
export function isAwaitingApproval(task: Pick<Task, "status">): boolean {
  return task.status === "awaiting_approval";
}

/**
 * Columns whose cards can be hidden: "not now" work in To Do, and finished work in In
 * Review the user doesn't want to look at yet.
 */
export function canHideInColumn(column: ColumnKey | null): boolean {
  return column === "todo" || column === "in_review";
}

/**
 * True when the task is a To Do or In Review card the user has hidden from the board.
 * Running and Done cards always show. The worker clears `hiddenOnBoard` when a run
 * starts, so a task hidden in To Do comes back when it runs and its result is never
 * hidden in In Review unless the user hides it there. Otherwise display only: it never
 * changes whether or when a task runs.
 */
export function isHiddenOnBoard(task: Task): boolean {
  // A card waiting for the user's approval is never hidden — it needs their attention.
  return Boolean(task.hiddenOnBoard) && canHideInColumn(columnFor(task)) && !isAwaitingApproval(task);
}

/**
 * True when the task is a To Do card queued to run later: still pending with a
 * `scheduledFor` time in the future. Once that time passes (or the user clicks
 * "Run now", which clears `scheduledFor`) it counts as ordinary queued work again.
 * Display only — the worker still picks it up at its scheduled time.
 */
export function isScheduledOnBoard(task: Task, now: Date = new Date()): boolean {
  if (task.status !== "pending" || !task.scheduledFor) return false;
  const at = new Date(task.scheduledFor).getTime();
  return Number.isFinite(at) && at > now.getTime();
}

/**
 * True when the card is an agent's planning cycle (label `agent-cycle`) rather than a task
 * doing work, so the board can leave it out (Board Settings → "Agent Cycles"). A cycle
 * waiting for the user's approval doesn't count — it needs their attention.
 */
export function isAgentCycleOnBoard(task: Pick<Task, "labels" | "status">): boolean {
  return isInternalPlanningRun(task.labels) && !isAwaitingApproval(task);
}

export interface BoardVisibility {
  /** Show To Do and In Review cards the user hid (Task.hiddenOnBoard). */
  showHidden: boolean;
  /** Show To Do cards scheduled to run in the future. */
  showScheduled: boolean;
}

/**
 * Drops hidden cards unless the board is set to show them, and future-scheduled
 * cards unless the board is set to show those. Passing a boolean is shorthand for
 * `{ showHidden, showScheduled: true }`.
 */
export function visibleOnBoard(tasks: Task[], visibility: boolean | BoardVisibility, now: Date = new Date()): Task[] {
  const { showHidden, showScheduled } =
    typeof visibility === "boolean" ? { showHidden: visibility, showScheduled: true } : visibility;
  return tasks.filter(
    (t) => (showHidden || !isHiddenOnBoard(t)) && (showScheduled || !isScheduledOnBoard(t, now)),
  );
}

/**
 * The "Needs attention" / "Urgent" chip on a task card, or null. Derived from what is open right
 * now, never remembered: a request the task is parked on (approval, tool request or team stage — it
 * stays awaiting_approval until the last one is decided, wherever that happens), or a finished
 * run's open flag. An approved tool request that is still installing waits for nobody.
 */
export function attentionChip(task: { status: string; flagLevel?: string | null; toolRequest?: string | null }): { level: RunFlagLevel; reason: "request" | "flag" } | null {
  if (task.status === "awaiting_approval") return isInstallingTools(task) ? null : { level: "attention", reason: "request" };
  return hasOpenFlag(task) ? { level: task.flagLevel as RunFlagLevel, reason: "flag" } : null;
}

/**
 * How often the board and task list refetch: quickly while something is moving or waiting for the
 * user (it may be handled in the Inbox, Slack or over the API), slowly otherwise, so a request on
 * an idle board still turns up without a reload.
 */
export function taskPollMs(tasks: Parameters<typeof attentionChip>[0][]): number {
  return tasks.some((t) => ACTIVE_STATUSES.has(t.status) || t.status === "awaiting_approval" || attentionChip(t)) ? 5_000 : 30_000;
}
