/**
 * Background work started by the agent inside a Claude CLI run (`Bash` with
 * `run_in_background`, background subagents, `Monitor`, workflows).
 *
 * The CLI reports each one on its stream-json output as `system` events:
 * `task_started` when it begins, `task_updated` as it changes (its `patch.status`
 * turns terminal when it ends) and `task_notification` once it has finished.
 *
 * Why the provider cares: an agent that kicks off a long render in the background and
 * then says "I'll check them when they finish" ends its turn. If the provider closes
 * stdin on that `result` event (its normal "nothing left to say" behaviour), the CLI
 * exits, the background work is killed, and the task is marked finished with the work
 * half done. Instead the provider keeps the session open while anything here is still
 * running, so the CLI can hand the agent the completion notification as a new turn.
 *
 * Pure (no I/O) so it can be unit-tested; the wiring lives in cli.ts.
 */

/** Task types worth keeping a run open for. Housekeeping (artifact watchers, dreams,
 * auto-mode scans) and remote agents aren't — they can outlive any run. */
const WAITABLE_TASK_TYPES = new Set(["local_bash", "local_agent", "local_workflow", "monitor_mcp", "mcp_task"]);

const TERMINAL_STATUSES = new Set(["completed", "failed", "killed", "stopped", "cancelled", "canceled", "error"]);

export interface CliTaskEvent {
  type: string;
  subtype?: string;
  task_id?: string;
  task_type?: string;
  description?: string;
  status?: string;
  skip_transcript?: boolean;
  patch?: { status?: string } | null;
}

export interface BackgroundTask {
  id: string;
  description: string;
  type?: string;
}

export class BackgroundTaskTracker {
  private readonly running = new Map<string, BackgroundTask>();
  /** Tasks that ended since the last call to `takeFinished()`. */
  private finished: Array<BackgroundTask & { status: string }> = [];

  /** Feeds one stream-json event. Returns true when it changed the set of running tasks. */
  handle(event: CliTaskEvent): boolean {
    if (event.type !== "system" || typeof event.task_id !== "string" || !event.task_id) return false;
    const id = event.task_id;
    if (event.subtype === "task_started") {
      if (event.task_type !== undefined && !WAITABLE_TASK_TYPES.has(event.task_type)) return false;
      if (event.skip_transcript) return false;
      this.running.set(id, { id, description: (event.description ?? "").trim(), type: event.task_type });
      return true;
    }
    if (event.subtype === "task_notification") return this.end(id, event.status ?? "completed");
    if (event.subtype === "task_updated" && event.patch?.status && TERMINAL_STATUSES.has(event.patch.status)) {
      return this.end(id, event.patch.status);
    }
    return false;
  }

  private end(id: string, status: string): boolean {
    const task = this.running.get(id);
    if (!task) return false;
    this.running.delete(id);
    this.finished.push({ ...task, status });
    return true;
  }

  /** Background work still running, oldest first. */
  get pending(): BackgroundTask[] {
    return [...this.running.values()];
  }

  get hasPending(): boolean {
    return this.running.size > 0;
  }

  /** The tasks that ended since the last call, and forgets them. */
  takeFinished(): Array<BackgroundTask & { status: string }> {
    const out = this.finished;
    this.finished = [];
    return out;
  }
}

function label(task: BackgroundTask): string {
  return task.description ? `"${task.description.length > 80 ? `${task.description.slice(0, 77)}…` : task.description}"` : task.id;
}

// ── Grace period ─────────────────────────────────────────────────────────────────────────────
//
// Keeping the session open for background work must not mean "forever": a background shell
// whose grandchildren never exit (a headless Chromium behind a wrapper script that survived a
// pkill, task cmxtpefn9000201mvo8hqc9cm) never reports completion, and the task sat `running`
// until someone cancelled it. So the wait is bounded: once the agent has ended its turn and the
// background work is still running after this long, the provider kills the leftover processes
// (whole process tree, see src/lib/process-tree.ts) and finishes the run on the agent's final
// result. Settings → AI → "Background task grace period"; the env var is the fallback when the
// setting isn't set.

export const BACKGROUND_GRACE_SETTING_KEY = "background_task_grace_minutes";
export const BACKGROUND_GRACE_ENV = "BACKGROUND_TASK_GRACE_MINUTES";
export const DEFAULT_BACKGROUND_GRACE_MINUTES = 10;
export const MIN_BACKGROUND_GRACE_MINUTES = 1;
export const MAX_BACKGROUND_GRACE_MINUTES = 240;

function parseGraceMinutes(raw: string | null | undefined): number | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_BACKGROUND_GRACE_MINUTES, Math.max(MIN_BACKGROUND_GRACE_MINUTES, Math.round(n)));
}

/**
 * The grace period in minutes: the Setting when it holds a positive number, else the env var,
 * else the default. Clamped to 1–240 minutes.
 */
export function resolveBackgroundGraceMinutes(setting: string | null | undefined, env?: string | null): number {
  return parseGraceMinutes(setting) ?? parseGraceMinutes(env) ?? DEFAULT_BACKGROUND_GRACE_MINUTES;
}

function formatMinutes(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes >= 1) {
    const whole = Math.round(minutes);
    return `${whole} minute${whole === 1 ? "" : "s"}`;
  }
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** Activity-log line for a turn that ended with background work still running. */
export function describeWaitingForBackground(tasks: BackgroundTask[], graceMs?: number): string {
  const names = tasks.slice(0, 3).map(label).join(", ");
  const more = tasks.length > 3 ? ` and ${tasks.length - 3} more` : "";
  const limit = graceMs && graceMs > 0 ? ` (at most ${formatMinutes(graceMs)})` : "";
  return tasks.length === 1
    ? `The agent ended its turn while a background task is still running (${names}). Keeping the session open until it finishes${limit}.`
    : `The agent ended its turn while ${tasks.length} background tasks are still running (${names}${more}). Keeping the session open until they finish${limit}.`;
}

/** Activity-log line for the grace period running out with background work still running. */
export function describeBackgroundGraceExpired(tasks: BackgroundTask[], graceMs: number): string {
  const names = tasks.slice(0, 3).map(label).join(", ");
  const more = tasks.length > 3 ? ` and ${tasks.length - 3} more` : "";
  const what = tasks.length === 1 ? `a background task (${names}) was` : `${tasks.length} background tasks (${names}${more}) were`;
  return `The agent finished its turn ${formatMinutes(graceMs)} ago and ${what} still running. ` +
    "Stopping the leftover background processes and finishing the task on the agent's final result.";
}

/**
 * Message handed to the agent when its background work has finished but the CLI didn't
 * start a new turn for it on its own — so the agent picks up where it said it would
 * ("I'll check them when they finish") instead of the run just sitting there.
 */
export function backgroundFinishedMessage(finished: Array<BackgroundTask & { status: string }>): string {
  const lines = finished.map((t) => `- ${label(t)}: ${t.status}`);
  return [
    "[Automatic message from the task runner]",
    finished.length === 1
      ? "The background task you were waiting for has finished:"
      : "The background tasks you were waiting for have finished:",
    ...lines,
    "",
    "Check their output and carry on with the task from where you left off. " +
      "Don't end your turn while background work you still need is running — the task is only finished once you've done everything it asks " +
      "and ended your reply with the completion marker.",
  ].join("\n");
}
