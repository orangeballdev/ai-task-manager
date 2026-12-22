/**
 * Freeing a finished task's repository clones while keeping the task. Only the clones
 * (`<workspace>/<alias>`, with their node_modules and build output) go: output/, the state file and
 * everything else at the workspace root stays. A later follow-up re-clones the task's branch.
 * Pure rules; git and disk are in workspace-cleanup-store.ts.
 */
import { isReadOnlyOutput } from "./output-type";
import { TERMINAL_STATUSES } from "./task-retention";

export const WORKSPACE_RETENTION_SETTING = "workspace_retention_hours";
export const DEFAULT_WORKSPACE_RETENTION_HOURS = 24;
/** Never sooner than this: the worker is still wrapping up just after a task's status changes. */
export const MIN_IDLE_MS = 10 * 60_000;

/** Hours to keep finished tasks' clones; 0 = never free them automatically. */
export function parseWorkspaceRetentionHours(value: string | null | undefined): number {
  if (!value?.trim()) return DEFAULT_WORKSPACE_RETENTION_HOURS;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_WORKSPACE_RETENTION_HOURS;
}

export interface CloneOwner {
  status: string;
  isRecurringTemplate: boolean;
  /** The last log line of the task, else when it last changed (PR sync touches the row all the time). */
  lastActiveAt: Date;
  /** It is the planning run of an agent cycle: "open" until the cycle has read its actions. */
  cycle: "none" | "open" | "ended";
}

/** Whether the task is finished with its clones. `retentionMs` null = free them as soon as it's safe. */
export function isDoneWithClones(t: CloneOwner, retentionMs: number | null, now: Date): boolean {
  if (t.isRecurringTemplate || !TERMINAL_STATUSES.includes(t.status) || t.cycle === "open") return false;
  const wait = t.cycle === "ended" ? MIN_IDLE_MS : Math.max(MIN_IDLE_MS, retentionMs ?? 0);
  return now.getTime() - t.lastActiveAt.getTime() >= wait;
}

/** What git says about a clone; null = the question couldn't be answered. */
export interface CloneState {
  dirty: boolean | null;
  /** Commits on HEAD or a local branch that no origin branch has. */
  unpushedCommits: number | null;
  stashes: number | null;
}

/** A clone goes only when nothing in it is unique. Read-only runs never deliver their clone's changes. */
export function isCloneDisposable(outputType: string | null | undefined, s: CloneState): boolean {
  if (isReadOnlyOutput(outputType)) return true;
  return s.dirty === false && s.unpushedCommits === 0 && s.stashes === 0;
}
