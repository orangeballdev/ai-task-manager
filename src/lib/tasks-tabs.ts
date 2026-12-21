// The tabs at the top of the Tasks pages: Board (/tasks/kanban), List (/tasks) and Scheduled
// (/tasks?tab=scheduled) — one place for everything a task can be, one-off tasks waiting for
// their time included. Pure and client-safe, unit-tested; rendered by
// src/components/TasksTabs.tsx, counted by src/lib/tasks-tabs-store.ts.
import { isScheduledOnBoard } from "./kanban-column";
import type { Task } from "./types";

export type TasksTab = "board" | "list" | "scheduled";
export const SCHEDULED_HREF = "/tasks?tab=scheduled";

/** The List tab's own filter (?tab=adhoc / ?tab=webhook; none = all). */
export type TaskListFilter = "all" | "adhoc" | "webhook";

export function taskListFilter(tab: string | null | undefined): TaskListFilter {
  return tab === "adhoc" || tab === "webhook" ? tab : "all";
}

export function tasksTabs(opts: { boardEnabled: boolean; scheduledCount: number }): { id: TasksTab; label: string; href: string; count?: number }[] {
  return [
    ...(opts.boardEnabled ? [{ id: "board" as const, label: "Board", href: "/tasks/kanban" }] : []),
    { id: "list", label: "List", href: "/tasks" },
    { id: "scheduled", label: "Scheduled", href: SCHEDULED_HREF, count: opts.scheduledCount || undefined },
  ];
}

/** One-off tasks still waiting for their scheduled time, soonest first. */
export function upcomingTasks(tasks: Task[], now: Date = new Date()): Task[] {
  return tasks
    .filter((t) => isScheduledOnBoard(t, now))
    .sort((a, b) => new Date(a.scheduledFor!).getTime() - new Date(b.scheduledFor!).getTime());
}
