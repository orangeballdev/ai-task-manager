// The "Start immediately" flow behind the task page's button and the board card's (wired up in
// src/components/start-immediately.ts): look for tasks running on the same repository, ask when
// there are any, then start. Browser-only pieces are passed in, so it can be tested.
import type { ConfirmOptions } from "@/components/ui/confirm-dialog";

export const START_IMMEDIATELY_FAILED = "Failed to start the task";

const STARTABLE_STATUSES = new Set(["pending", "paused", "throttled", "failed", "killed", "timedout"]);

/** Waiting (queued, scheduled, in the backlog, backing off) or stopped short, and able to run at all. */
export function canStartImmediately(task: { status: string; isRecurringTemplate?: boolean; reviewOnly?: boolean; startImmediatelyAt?: string | Date | null }): boolean {
  return !task.isRecurringTemplate && !task.reviewOnly && !task.startImmediatelyAt && STARTABLE_STATUSES.has(task.status);
}

export function sameRepositoryConfirm(running: { title: string }[]): ConfirmOptions {
  const [first, ...rest] = running;
  const names = rest.length === 0 ? `"${first.title}" is` : `"${first.title}" and ${rest.length} other task${rest.length === 1 ? "" : "s"} are`;
  return {
    title: "Start alongside a running task?",
    description: `${names} already running on the same repository. ${rest.length === 0 ? "Both" : "All of them"} will run at once and may conflict.`,
    confirmLabel: "Start anyway",
  };
}

export interface StartImmediatelyDeps {
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

export type StartImmediatelyOutcome =
  | { status: "started"; task: Record<string, unknown> }
  | { status: "cancelled" }
  | { status: "failed"; message: string };

export async function runStartImmediatelyFlow(taskId: string, deps: StartImmediatelyDeps): Promise<StartImmediatelyOutcome> {
  const url = `/api/tasks/${taskId}/start-immediately`;
  try {
    const check = await deps.fetch(url);
    if (!check.ok) return { status: "failed", message: START_IMMEDIATELY_FAILED };
    const { runningOnSameRepository: running } = (await check.json()) as { runningOnSameRepository: { title: string }[] };
    if (running.length > 0 && !(await deps.confirm(sameRepositoryConfirm(running)))) return { status: "cancelled" };
    const res = await deps.fetch(url, { method: "POST" });
    const body = (await res.json().catch(() => null)) as { error?: string; task?: Record<string, unknown> } | null;
    if (!res.ok || !body?.task) return { status: "failed", message: body?.error || START_IMMEDIATELY_FAILED };
    return { status: "started", task: body.task };
  } catch {
    return { status: "failed", message: START_IMMEDIATELY_FAILED };
  }
}
