"use client";

import { RecurringTemplateList } from "@/components/RecurringTemplateList";
import { TaskList } from "@/components/TaskList";
import { UpcomingTasks } from "@/components/UpcomingTasks";
import { taskListFilter, type TaskListFilter } from "@/lib/tasks-tabs";
import type { Task } from "@/lib/types";
import Link from "next/link";
import { Flame, LayoutGrid, LayoutList, List, Table2, Webhook, Zap } from "lucide-react";
import { useState, useMemo, useCallback } from "react";
import { toast } from "sonner";
import { useRouter, useSearchParams } from "next/navigation";
import { setViewMode, useViewMode, type ViewMode } from "@/lib/use-layout-preferences";
import { getAnalytics } from "@/components/WebAnalytics";

export type { ViewMode } from "@/lib/use-layout-preferences";

/** All / Ad-hoc / Webhook: filter chips inside the List tab. */
function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full border px-[13px] text-[13.5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
        active ? "border-primary bg-primary text-primary-foreground" : "border-line2 bg-background text-[var(--duet-text2)] hover:bg-hover"
      }`}
    >
      {children}
    </button>
  );
}

function CountBadge({ count, active }: { count: number; active: boolean }) {
  return (
    <span
      className={`text-[12.5px] tabular-nums ${active ? "opacity-65" : "text-faint"}`}
    >
      {count}
    </span>
  );
}

const LAYOUTS: { mode: ViewMode; label: string; Icon: typeof List }[] = [
  { mode: "list", label: "List", Icon: LayoutList },
  { mode: "grid", label: "Grid", Icon: LayoutGrid },
  { mode: "table", label: "Table", Icon: Table2 },
];

// List / grid / table switch, beside the tabs. The same preference is in Settings → Layout.
function LayoutToggle({ value }: { value: ViewMode }) {
  return (
    <div className="hidden sm:flex items-center gap-0.5 rounded-lg border border-border p-0.5 shrink-0" role="group" aria-label="Layout">
      {LAYOUTS.map(({ mode, label, Icon }) => (
        <button
          key={mode}
          type="button"
          onClick={() => setViewMode(mode)}
          aria-pressed={value === mode}
          title={`${label} layout`}
          className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors ${
            value === mode ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Icon className="size-3.5" />
          <span className="hidden md:inline">{label}</span>
        </button>
      ))}
    </div>
  );
}

export type InstanceStats = Record<string, { completed: number; failed: number; total: number }>;

export function TasksPageView({
  tasks,
  scheduledTasks,
  webhookTasks,
  upcoming,
  recurringTemplates,
  instanceStats = {},
}: {
  tasks: Task[];
  scheduledTasks: Task[];
  webhookTasks: Task[];
  /** One-off tasks waiting for their scheduled time, soonest first. */
  upcoming: Task[];
  recurringTemplates: Task[];
  instanceStats?: InstanceStats;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  // The page's tab and the list's filter both live in ?tab=, so Back restores them.
  const tab = searchParams.get("tab");
  const scheduled = tab === "scheduled";
  const filter = taskListFilter(tab);
  const [runningHailMary, setRunningHailMary] = useState(false);
  const viewMode = useViewMode();

  // Everything is already loaded, so a filter only changes the URL (no server round trip).
  const selectFilter = (next: TaskListFilter) =>
    window.history.replaceState(null, "", next === "all" ? "/tasks" : `/tasks?tab=${next}`);

  const enabledCount = recurringTemplates.filter((t) => t.isEnabled).length;
  const hailMaryCount = recurringTemplates.filter((t) => t.isHailMary && t.isEnabled).length;

  const handleRunAllHailMary = useCallback(async () => {
    setRunningHailMary(true);
    try {
      const res = await fetch("/api/tasks/bulk-hail-mary", { method: "POST" });
      if (res.ok) {
        const data = await res.json() as { count: number };
        if (data.count === 0) {
          toast.info("No enabled Hail Mary tasks to run");
        } else {
          getAnalytics()?.capture("task_action", { action: "hail_mary", count: data.count });
          toast.success(`${data.count} Hail Mary task instance${data.count !== 1 ? "s" : ""} queued`);
          router.refresh();
        }
      } else {
        toast.error("Failed to run Hail Mary tasks");
      }
    } catch {
      toast.error("Failed to run Hail Mary tasks");
    } finally {
      setRunningHailMary(false);
    }
  }, [router]);

  // "no_changes" tasks ran to completion (just without code changes), so treat them as
  // inactive alongside the other terminal statuses when counting active tasks per tab.
  const INACTIVE_STATUSES = ["completed", "no_changes", "failed", "killed", "timedout"] as const;
  const adHocActiveCount = tasks.filter((t) => !INACTIVE_STATUSES.includes(t.status as typeof INACTIVE_STATUSES[number])).length;
  const webhookActiveCount = webhookTasks.filter((t) => !INACTIVE_STATUSES.includes(t.status as typeof INACTIVE_STATUSES[number])).length;

  // All non-template tasks combined for the "All" tab (sorted by updatedAt desc)
  const allTasks = useMemo(() => {
    return [...tasks, ...scheduledTasks, ...webhookTasks].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }, [tasks, scheduledTasks, webhookTasks]);
  const allActiveCount = allTasks.filter((t) => !INACTIVE_STATUSES.includes(t.status as typeof INACTIVE_STATUSES[number])).length;

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-center gap-2">
        {!scheduled && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by source">
            <FilterChip active={filter === "all"} onClick={() => selectFilter("all")}>
              <List className="size-3.5" aria-hidden="true" />
              All
              {allTasks.length > 0 && <CountBadge count={allActiveCount || allTasks.length} active={filter === "all"} />}
            </FilterChip>
            <FilterChip active={filter === "adhoc"} onClick={() => selectFilter("adhoc")}>
              <Zap className="size-3.5" aria-hidden="true" />
              Ad-hoc
              {tasks.length > 0 && <CountBadge count={adHocActiveCount || tasks.length} active={filter === "adhoc"} />}
            </FilterChip>
            <FilterChip active={filter === "webhook"} onClick={() => selectFilter("webhook")}>
              <Webhook className="size-3.5" aria-hidden="true" />
              Webhook
              {webhookTasks.length > 0 && <CountBadge count={webhookActiveCount || webhookTasks.length} active={filter === "webhook"} />}
            </FilterChip>
          </div>
        )}
        <div className="ml-auto"><LayoutToggle value={viewMode} /></div>
      </div>

      {!scheduled && filter === "all" && (
        <TaskList initialTasks={allTasks} viewMode={viewMode} />
      )}

      {!scheduled && filter === "adhoc" && <TaskList initialTasks={tasks} viewMode={viewMode} />}

      {scheduled && (
        <div className="flex flex-col gap-8">
          {upcoming.length > 0 && (
            <section className="flex flex-col gap-3">
              <h2 className="text-sm font-medium text-foreground">
                Upcoming <span className="text-muted-foreground font-normal">· one-off tasks waiting for their time</span>
              </h2>
              <UpcomingTasks tasks={upcoming} />
            </section>
          )}
          {recurringTemplates.length === 0 ? (
            <div className="text-center py-16 text-muted-foreground">
              {upcoming.length > 0 ? "No recurring tasks yet." : "No scheduled tasks yet."}{" "}
              <Link href="/tasks/new" className="text-blue-400 hover:text-blue-300 underline">
                Create a recurring task
              </Link>
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-medium text-foreground">
                  Recurring <span className="text-muted-foreground font-normal">· {enabledCount} of {recurringTemplates.length} enabled</span>
                </h2>
                {hailMaryCount > 0 && (
                  <button
                    type="button"
                    disabled={runningHailMary}
                    onClick={() => void handleRunAllHailMary()}
                    className="flex items-center gap-1.5 text-xs font-medium text-orange-400 hover:text-orange-300 transition-colors disabled:opacity-50 disabled:cursor-not-allowed ml-auto"
                    title={`Run all ${hailMaryCount} Hail Mary task${hailMaryCount !== 1 ? "s" : ""} now`}
                  >
                    <Flame size={13} />
                    {runningHailMary ? "Running…" : `Run Hail Mary (${hailMaryCount})`}
                  </button>
                )}
              </div>
              <RecurringTemplateList initialTemplates={recurringTemplates} instanceStats={instanceStats} viewMode={viewMode} />
            </div>
          )}
        </div>
      )}

      {!scheduled && filter === "webhook" && (
        <>
          {webhookTasks.length === 0 ? (
            <div className="text-center py-16 text-muted-foreground flex flex-col items-center gap-3">
              <p>No webhook-triggered tasks yet.</p>
              <a
                href="/webhooks"
                className="inline-flex items-center gap-1.5 text-sm bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md font-medium transition-colors"
              >
                <Webhook className="size-4" />
                Add New Webhook
              </a>
            </div>
          ) : (
            <TaskList initialTasks={webhookTasks} viewMode={viewMode} />
          )}
        </>
      )}
    </div>
  );
}
