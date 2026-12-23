"use client";
import { useState, useCallback, useEffect, useRef, type ReactNode, type SyntheticEvent } from "react";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { SortableContext, verticalListSortingStrategy, arrayMove } from "@dnd-kit/sortable";
import { ArrowDownUp, ChevronDown, Filter, RotateCcw, Star, Tag, Trash2, X } from "lucide-react";
import { useCompactView, type ViewMode } from "@/lib/use-layout-preferences";
import { TaskCard } from "./TaskCard";
import { TaskTable } from "./TaskTable";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Task } from "@/lib/types";
import { isHiddenOnBoard } from "@/lib/kanban-column";
import { toast } from "sonner";
import { confirm, confirmWithOption } from "@/components/ui/confirm-dialog";
import { deleteOutputsOption } from "@/components/delete-outputs-option";
import { getAnalytics } from "@/components/WebAnalytics";

const ACTIVE_STATUSES = new Set(["pending", "running", "paused", "throttled", "awaiting_approval"]);
const FILTERABLE_STATUSES = ["completed", "no_changes", "failed", "killed", "timedout"] as const;
const TERMINAL_STATUSES = new Set(["completed", "no_changes", "failed", "killed", "timedout"]);
const PINNED_STORAGE_KEY = "pinned-tasks";
const TASK_LIST_FILTERS_KEY = "task-list-filters";

type SortMode = "default" | "newest" | "oldest" | "cost-desc" | "title-asc";
const SORT_LABELS: Record<SortMode, string> = {
  default: "Default order",
  newest: "Newest first",
  oldest: "Oldest first",
  "cost-desc": "Highest cost",
  "title-asc": "Title A–Z",
};

interface TaskListFilters {
  hiddenStatuses: string[];
  hideDisabled: boolean;
  // Hide To Do tasks the user hid on the board (Task.hiddenOnBoard, "not now" work).
  hideHiddenTasks: boolean;
  sortMode: SortMode;
  repoFilter: string | null;
  labelFilter: string | null;
}

const DEFAULT_TASK_LIST_FILTERS: TaskListFilters = {
  hiddenStatuses: ["completed", "no_changes", "failed", "killed", "timedout"],
  hideDisabled: true,
  hideHiddenTasks: true,
  sortMode: "default",
  repoFilter: null,
  labelFilter: null,
};

function loadTaskListFilters(): TaskListFilters {
  if (typeof window === "undefined") return DEFAULT_TASK_LIST_FILTERS;
  try {
    const raw = localStorage.getItem(TASK_LIST_FILTERS_KEY);
    if (!raw) return DEFAULT_TASK_LIST_FILTERS;
    return { ...DEFAULT_TASK_LIST_FILTERS, ...(JSON.parse(raw) as Partial<TaskListFilters>) };
  } catch {
    return DEFAULT_TASK_LIST_FILTERS;
  }
}

function saveTaskListFilters(filters: TaskListFilters) {
  try {
    localStorage.setItem(TASK_LIST_FILTERS_KEY, JSON.stringify(filters));
  } catch { /* ignore */ }
}

function loadPinnedIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(PINNED_STORAGE_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function savePinnedIds(ids: Set<string>): void {
  try {
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(Array.from(ids)));
  } catch { /* ignore */ }
}

/** One "filter by" menu (repository, label). `null` means no filter. */
function FilterMenu({ icon, name, title, allLabel, value, onChange, options }: {
  icon: ReactNode;
  name: string;
  title: string;
  allLabel: string;
  value: string | null;
  onChange: (value: string | null) => void;
  options: { value: string; content: ReactNode }[];
}) {
  // The clear button sits inside the menu's trigger, which opens on press as well as on click.
  const stop = (e: SyntheticEvent) => e.stopPropagation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={`${buttonVariants({ variant: value !== null ? "secondary" : "ghost", size: "sm" })} max-w-full`}
        title={title}
      >
        {icon}
        <span className="min-w-0 truncate">{value ?? name}</span>
        {value !== null ? (
          <span
            className="ml-0.5 text-muted-foreground hover:text-foreground touch:-my-3 touch:-mr-2.5 touch:ml-0 touch:p-3.5"
            onPointerDown={stop}
            onMouseDown={stop}
            onClick={(e) => { stop(e); onChange(null); }}
            aria-label={`Clear ${name.toLowerCase()} filter`}
          >
            <X className="size-3" />
          </span>
        ) : (
          <ChevronDown className="size-3" />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-[180px] sm:max-w-80">
        <DropdownMenuRadioGroup value={value ?? ""} onValueChange={(v) => onChange((v as string) || null)}>
          <DropdownMenuRadioItem value="" closeOnClick>{allLabel}</DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {options.map((o) => (
            <DropdownMenuRadioItem key={o.value} value={o.value} closeOnClick>{o.content}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function TaskList({ initialTasks, viewMode = "list" }: { initialTasks: Task[]; viewMode?: ViewMode }) {
  const router = useRouter();
  const [tasks, setTasks] = useState(initialTasks);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: sync local state when parent passes new tasks
  useEffect(() => { setTasks(initialTasks); }, [initialTasks]);
  const [hiddenStatuses, setHiddenStatuses] = useState<Set<string>>(new Set(["completed", "no_changes", "failed", "killed", "timedout"]));
  const [hideDisabled, setHideDisabled] = useState(true);
  const [hideHiddenTasks, setHideHiddenTasks] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>("default");
  const compactView = useCompactView();
  const [repoFilter, setRepoFilter] = useState<string | null>(null);
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => loadPinnedIds());
  // Track tasks pending deletion so we can undo within the grace period
  const deleteTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const deletedTasksRef = useRef<Map<string, Task>>(new Map());
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  );

  // Load filters from localStorage on mount (client only — reading it during
  // render would make the server and client markup disagree).
  useEffect(() => {
    const saved = loadTaskListFilters();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHiddenStatuses(new Set(saved.hiddenStatuses));
    setHideDisabled(saved.hideDisabled);
    setHideHiddenTasks(saved.hideHiddenTasks);
    setSortMode(saved.sortMode);
    setRepoFilter(saved.repoFilter);
    setLabelFilter(saved.labelFilter);
  }, []);

  // Persist filters to localStorage whenever they change
  useEffect(() => {
    saveTaskListFilters({
      hiddenStatuses: Array.from(hiddenStatuses),
      hideDisabled,
      hideHiddenTasks,
      sortMode,
      repoFilter,
      labelFilter,
    });
  }, [hiddenStatuses, hideDisabled, hideHiddenTasks, sortMode, repoFilter, labelFilter]);

  const refreshTasks = useCallback(async () => {
    try {
      const res = await fetch("/api/tasks");
      if (!res.ok) return;
      const fresh: Task[] = await res.json();
      setTasks((prev) => prev.map((t) => fresh.find((f) => f.id === t.id) ?? t));
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    const hasActive = tasks.some((t) => ACTIVE_STATUSES.has(t.status));
    if (!hasActive) return;
    const interval = setInterval(refreshTasks, 5000);
    return () => clearInterval(interval);
  }, [tasks, refreshTasks]);

  const beginDelete = useCallback(() => setDeleting(true), []);
  const endDelete = useCallback(() => setDeleting(false), []);

  const handleDelete = useCallback((id: string) => {
    // Find and stash the task before removing it
    setTasks((prev) => {
      const task = prev.find((t) => t.id === id);
      if (!task) return prev;
      deletedTasksRef.current.set(id, task);
      return prev.filter((t) => t.id !== id);
    });

    // Schedule the actual API delete after a 5-second grace period
    const timeout = setTimeout(async () => {
      deleteTimeoutsRef.current.delete(id);
      deletedTasksRef.current.delete(id);
      beginDelete();
      try {
        const res = await fetch(`/api/tasks/${id}`, { method: "DELETE" });
        if (!res.ok) {
          toast.error("Failed to delete task, it may already be gone.");
        }
      } catch {
        toast.error("Failed to delete task");
      } finally {
        endDelete();
      }
    }, 5000);
    deleteTimeoutsRef.current.set(id, timeout);

    // Show toast with Undo action
    toast("Task deleted", {
      action: {
        label: "Undo",
        onClick: () => {
          // Cancel the pending delete and restore the task
          const pending = deleteTimeoutsRef.current.get(id);
          if (pending) {
            clearTimeout(pending);
            deleteTimeoutsRef.current.delete(id);
          }
          const task = deletedTasksRef.current.get(id);
          if (task) {
            deletedTasksRef.current.delete(id);
            setTasks((prev) => {
              // Re-insert at the original position by createdAt order (approximate)
              const withRestored = [...prev, task];
              return withRestored.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
            });
            toast.success("Task restored");
          }
        },
      },
      duration: 5000,
    });
  }, [beginDelete, endDelete]);

  const handleRetry = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/tasks/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "pending", nextRetryAt: null, retryCount: 0 }),
      });
      if (res.ok) {
        const updated = await res.json();
        setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...updated } : t)));
      } else {
        toast.error("Failed to retry task");
      }
    } catch {
      toast.error("Failed to retry task");
    }
  }, []);

  const handleResume = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/tasks/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "pending", nextRetryAt: null }),
      });
      if (res.ok) {
        const updated = await res.json();
        setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...updated } : t)));
      } else {
        toast.error("Failed to resume task");
      }
    } catch {
      toast.error("Failed to resume task");
    }
  }, []);

  const handleToggle = useCallback(async (id: string, enabled: boolean) => {
    try {
      const res = await fetch(`/api/tasks/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isEnabled: enabled }),
      });
      if (res.ok) {
        const updated = await res.json();
        setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...updated } : t)));
        toast.success(enabled ? "Task enabled" : "Task disabled");
      } else {
        toast.error("Failed to update task");
      }
    } catch {
      toast.error("Failed to update task");
    }
  }, []);

  const handleRunNow = useCallback(async (id: string) => {
    const task = tasks.find((t) => t.id === id);
    const isBacklog = task && !task.isEnabled;
    try {
      const res = await fetch(`/api/tasks/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isBacklog ? { isEnabled: true, scheduledFor: null } : { scheduledFor: null }),
      });
      if (res.ok) {
        const updated = await res.json();
        setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...updated } : t)));
      } else {
        toast.error("Failed to run task");
      }
    } catch {
      toast.error("Failed to run task");
    }
  }, [tasks]);

  const toggleStatus = useCallback((status: string) => {
    setHiddenStatuses((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  }, []);

  const handleBulkClear = useCallback(async (status: "completed" | "no_changes" | "failed" | "killed" | "timedout" | "all") => {
    const label =
      status === "all" ? "all finished tasks" :
      status === "completed" ? "all completed tasks" :
      status === "no_changes" ? "all no-changes tasks" :
      status === "failed" ? "all failed tasks" :
      status === "killed" ? "all killed tasks" :
      "all timed-out tasks";
    const { confirmed, checked: deleteOutputs } = await confirmWithOption({
      title: "Delete tasks",
      description: `Delete ${label}? This cannot be undone.`,
      confirmLabel: "Delete",
      variant: "destructive",
      option: await deleteOutputsOption({ status }, 2),
    });
    if (!confirmed) return;
    setClearing(true);
    beginDelete();
    try {
      const res = await fetch("/api/tasks/delete-by-status", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, deleteOutputs }),
      });
      const data = await res.json() as { ok: boolean; count?: number; error?: string };
      if (!res.ok || !data.ok) {
        toast.error(data.error ?? "Failed to delete tasks");
        return;
      }
      if (status === "all") {
        setTasks([]);
      } else {
        setTasks((prev) => prev.filter((t) => t.status !== status));
      }
      toast.success(`Deleted ${data.count ?? 0} task${data.count === 1 ? "" : "s"}`);
      router.refresh();
    } catch {
      toast.error("Failed to delete tasks");
    } finally {
      setClearing(false);
      endDelete();
    }
  }, [router, beginDelete, endDelete]);

  const handleBulkRetry = useCallback(async (statuses: string[]) => {
    const label = statuses.length === 1 ? `all ${statuses[0]} tasks` : "all failed/killed/timed-out tasks";
    const ok = await confirm({
      title: "Retry tasks",
      description: `Retry ${label}? They will be re-queued as pending.`,
      confirmLabel: "Retry",
    });
    if (!ok) return;
    setRetrying(true);
    try {
      const res = await fetch("/api/tasks/bulk-retry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ statuses }),
      });
      const data = await res.json() as { ok: boolean; count?: number; error?: string };
      if (!res.ok || !data.ok) {
        toast.error(data.error ?? "Failed to retry tasks");
        return;
      }
      setTasks((prev) =>
        prev.map((t) =>
          statuses.includes(t.status)
            ? { ...t, status: "pending" as typeof t.status, retryCount: 0, nextRetryAt: null }
            : t
        )
      );
      getAnalytics()?.capture("task_action", { action: "bulk_retry", count: data.count ?? 0 });
      toast.success(`Queued ${data.count ?? 0} task${data.count === 1 ? "" : "s"} for retry`);
      router.refresh();
    } catch {
      toast.error("Failed to retry tasks");
    } finally {
      setRetrying(false);
    }
  }, [router]);

  const handleEditThrottled = useCallback(async (id: string) => {
    try {
      await fetch(`/api/tasks/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isEnabled: false }),
      });
    } catch {
      // non-fatal — still navigate
    }
    router.push(`/tasks/${id}/edit?reenable=true`);
  }, [router]);

  const handleMoveToTop = useCallback(async (id: string) => {
    setTasks((prev) => {
      const idx = prev.findIndex((t) => t.id === id);
      if (idx <= 0) return prev;
      const reordered = [prev[idx], ...prev.slice(0, idx), ...prev.slice(idx + 1)]
        .map((t, i) => ({ ...t, position: i }));
      // Fire-and-forget the reorder API call
      fetch("/api/tasks/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: reordered.map((t) => t.id) }),
      }).catch(() => toast.error("Failed to save order"));
      return reordered;
    });
  }, []);

  const handlePin = useCallback((id: string) => {
    setPinnedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      savePinnedIds(next);
      return next;
    });
  }, []);

  const handleDragEnd = useCallback(
    async (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const oldIndex = tasks.findIndex((t) => t.id === active.id);
      const newIndex = tasks.findIndex((t) => t.id === over.id);
      const reordered = arrayMove(tasks, oldIndex, newIndex).map((t, i) => ({ ...t, position: i }));
      setTasks(reordered);

      try {
        await fetch("/api/tasks/reorder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: reordered.map((t) => t.id) }),
        });
      } catch {
        toast.error("Failed to save order");
        setTasks(tasks);
      }
    },
    [tasks]
  );

  // Compute queue positions for pending tasks (mirrors worker pick-up order: position asc).
  // Only tasks that are immediately runnable count toward the queue:
  // pending + enabled + not scheduled in the future + not waiting on an incomplete dependency.
  const now = new Date();
  const isRunnable = (t: Task) =>
    t.status === "pending" &&
    t.isEnabled &&
    (!t.scheduledFor || new Date(t.scheduledFor) <= now) &&
    (!t.dependsOn || t.dependsOn.status === "completed" || t.dependsOn.status === "no_changes");
  const queuePositions = new Map<string, number>();
  [...tasks]
    .filter(isRunnable)
    .sort((a, b) => a.position - b.position)
    .forEach((t, i) => queuePositions.set(t.id, i + 1));

  // "Next running" rank: groups tasks by how soon they'll run, mirroring the worker's
  // own pick-up logic. 0 = running now, 1 = next up in the runnable queue (drag to reorder),
  // 2 = paused/throttled (will retry), 3 = pending but blocked/scheduled for later, 4 = terminal.
  const runRank = (t: Task): number => {
    if (t.status === "running") return 0;
    if (TERMINAL_STATUSES.has(t.status)) return 4;
    if (t.status === "paused" || t.status === "throttled") return 2;
    return isRunnable(t) ? 1 : 3;
  };
  const runSecondary = (t: Task): number => {
    switch (runRank(t)) {
      case 1: return t.position;
      case 2: return t.nextRetryAt ? new Date(t.nextRetryAt).getTime() : Infinity;
      case 3: return t.scheduledFor ? new Date(t.scheduledFor).getTime() : Infinity;
      default: return -new Date(t.updatedAt).getTime();
    }
  };

  // Collect unique repos across all tasks for the filter dropdown
  const allRepos = Array.from(
    new Map(
      tasks.flatMap((t) => t.repos).map((r) => [r.alias, r])
    ).values()
  ).sort((a, b) => a.alias.localeCompare(b.alias));

  // Collect unique labels across all tasks for the label filter dropdown
  const allLabels = Array.from(
    new Set(
      tasks.flatMap((t) => {
        if (!t.labels) return [];
        try { return JSON.parse(t.labels) as string[]; } catch { return []; }
      })
    )
  ).sort((a, b) => a.localeCompare(b));

  const visibleTasks = tasks
    .filter((t) => !hiddenStatuses.has(t.status))
    .filter((t) => !hideDisabled || t.isEnabled)
    .filter((t) => !hideHiddenTasks || !isHiddenOnBoard(t))
    .filter((t) => {
      if (!repoFilter) return true;
      return t.repos.some((r) => r.alias === repoFilter);
    })
    .filter((t) => {
      if (!labelFilter) return true;
      if (!t.labels) return false;
      try {
        const taskLabels = JSON.parse(t.labels) as string[];
        return taskLabels.includes(labelFilter);
      } catch { return false; }
    })
    .sort((a, b) => {
      // Pinned tasks always sort to the top, regardless of other sort modes
      const aPinned = pinnedIds.has(a.id);
      const bPinned = pinnedIds.has(b.id);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      // In default mode: order by how soon a task will next run (running now, then the
      // runnable queue in drag-and-drop order, then paused/scheduled, then terminal last).
      if (sortMode === "default") {
        const rankDiff = runRank(a) - runRank(b);
        if (rankDiff !== 0) return rankDiff;
        return runSecondary(a) - runSecondary(b);
      }
      // User-selected sort modes
      if (sortMode === "newest") return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (sortMode === "oldest") return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      if (sortMode === "cost-desc") return (b.estimatedCost ?? 0) - (a.estimatedCost ?? 0);
      if (sortMode === "title-asc") return a.title.localeCompare(b.title);
      return 0;
    });
  const counts = Object.fromEntries(
    FILTERABLE_STATUSES.map((s) => [s, tasks.filter((t) => t.status === s).length])
  );
  const disabledCount = tasks.filter((t) => !t.isEnabled).length;
  const hiddenTaskCount = tasks.filter(isHiddenOnBoard).length;

  const statCounts = ["pending", "paused", "completed", "no_changes", "failed", "killed", "timedout"].map((s) => ({
    status: s,
    count: tasks.filter((t) => t.status === s).length,
  }));
  const runningCount = tasks.filter((t) => t.status === "running").length;

  const statsBar = (
    <div className="flex flex-col gap-2 mb-4">
      {/* Row 1: primary filters */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <div className="flex items-center gap-2 flex-wrap">
        {/* Repo filter dropdown — only shown when tasks have repos attached */}
        {allRepos.length > 0 && (
          <FilterMenu
            icon={<Filter className="size-3.5" />}
            name="Repo"
            title="Filter by repository"
            allLabel="All repositories"
            value={repoFilter}
            onChange={setRepoFilter}
            options={allRepos.map((repo) => ({
              value: repo.alias,
              content: (
                <span className="flex min-w-0 flex-col">
                  <span className="break-words font-mono">{repo.alias}</span>
                  <span className="truncate text-xs opacity-60">{repo.url}</span>
                </span>
              ),
            }))}
          />
        )}
        {/* Label filter dropdown — only shown when tasks have labels */}
        {allLabels.length > 0 && (
          <FilterMenu
            icon={<Tag className="size-3.5" />}
            name="Label"
            title="Filter by label"
            allLabel="All labels"
            value={labelFilter}
            onChange={setLabelFilter}
            options={allLabels.map((label) => ({
              value: label,
              content: (
                <span className="flex min-w-0 items-center gap-1.5">
                  <Tag className="size-3" />
                  <span className="min-w-0 break-words">{label}</span>
                </span>
              ),
            }))}
          />
        )}
        {/* Sort dropdown */}
        <DropdownMenu>
          <DropdownMenuTrigger
            className={buttonVariants({ variant: sortMode !== "default" ? "secondary" : "ghost", size: "sm" })}
            title="Sort tasks"
          >
            <ArrowDownUp className="size-3.5" />
            {sortMode !== "default" ? SORT_LABELS[sortMode] : "Sort"}
            <ChevronDown className="size-3" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto min-w-[160px]">
            <DropdownMenuRadioGroup value={sortMode} onValueChange={(v) => setSortMode(v as SortMode)}>
              {(Object.entries(SORT_LABELS) as [SortMode, string][]).map(([mode, label]) => (
                <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>{label}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {/* Bulk-clear dropdown — only shown when there are terminal tasks to remove */}
        {FILTERABLE_STATUSES.some((s) => counts[s] > 0) && (
          <DropdownMenu>
            <DropdownMenuTrigger
              className={buttonVariants({ variant: "ghost", size: "sm" })}
              disabled={clearing || deleting}
            >
              <Trash2 className="size-3.5" />
              Clear
              <ChevronDown className="size-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-[170px]">
              {FILTERABLE_STATUSES
                .filter((s) => counts[s] > 0)
                .map((s) => (
                  <DropdownMenuItem key={s} className="capitalize" onClick={() => void handleBulkClear(s)}>
                    Clear {s.replace(/_/g, " ")} ({counts[s]})
                  </DropdownMenuItem>
                ))}
              {FILTERABLE_STATUSES.filter((s) => counts[s] > 0).length > 1 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onClick={() => void handleBulkClear("all")}>
                    Clear all finished
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {/* Bulk-retry button — shown when there are failed/killed/timed-out tasks */}
        {(counts["failed"] > 0 || counts["killed"] > 0 || counts["timedout"] > 0) && (
          <Button
            variant="ghost"
            size="sm"
            disabled={retrying}
            onClick={() => {
              const statusesToRetry = (["failed", "killed", "timedout"] as const).filter((s) => counts[s] > 0);
              void handleBulkRetry(statusesToRetry);
            }}
            className="gap-1 shrink-0"
            title="Re-queue all failed, killed, and timed-out tasks as pending"
          >
            <RotateCcw className="size-3.5" />
            {retrying ? "Retrying…" : "Retry failed"}
          </Button>
        )}
        </div>
      </div>
      <p className="text-sm text-zinc-500">
        {runningCount > 0 && <span className="text-blue-400">{runningCount} running · </span>}
        {statCounts.map(({ status, count }, i) => (
          <span key={status}>
            {count} {status.replace(/_/g, " ")}{i < statCounts.length - 1 ? " · " : ""}
          </span>
        ))}
        {repoFilter &&<span className="text-sky-400/80"> · repo: {repoFilter}</span>}
        {labelFilter && <span className="text-primary/70"> · label: {labelFilter}</span>}
        {pinnedIds.size > 0 && <span className="text-yellow-400/70"> · <Star className="inline size-3 fill-yellow-400 text-yellow-400 relative -top-px" /> {pinnedIds.size} pinned</span>}
      </p>
    </div>
  );

  const hasFilters = FILTERABLE_STATUSES.some((s) => counts[s] > 0) || disabledCount > 0 || hiddenTaskCount > 0;
  const filterBar = hasFilters && (
    <div className="flex gap-2 mb-3 flex-wrap">
      {FILTERABLE_STATUSES.map((status) => {
        if (counts[status] === 0) return null;
        const hidden = hiddenStatuses.has(status);
        return (
          <button
            key={status}
            onClick={() => toggleStatus(status)}
            className={`text-xs px-3 py-1 touch:min-h-10 rounded-full border transition-colors ${
              hidden
                ? "border-zinc-700 text-zinc-500 bg-transparent"
                : "border-zinc-500 text-zinc-300 bg-zinc-800"
            }`}
          >
            {hidden ? "Show" : "Hide"} {status.replace(/_/g, " ")} ({counts[status]})
          </button>
        );
      })}
      {disabledCount > 0 && (
        <button
          onClick={() => setHideDisabled((h) => !h)}
          className={`text-xs px-3 py-1 touch:min-h-10 rounded-full border transition-colors ${
            hideDisabled
              ? "border-zinc-700 text-zinc-500 bg-transparent"
              : "border-zinc-500 text-zinc-300 bg-zinc-800"
          }`}
        >
          {hideDisabled ? "Show" : "Hide"} backlog ({disabledCount})
        </button>
      )}
      {hiddenTaskCount > 0 && (
        <button
          onClick={() => setHideHiddenTasks((h) => !h)}
          title="To Do tasks hidden from the board"
          className={`text-xs px-3 py-1 touch:min-h-10 rounded-full border transition-colors ${
            hideHiddenTasks
              ? "border-zinc-700 text-zinc-500 bg-transparent"
              : "border-zinc-500 text-zinc-300 bg-zinc-800"
          }`}
        >
          {hideHiddenTasks ? "Show" : "Hide"} hidden ({hiddenTaskCount})
        </button>
      )}
    </div>
  );


  if (tasks.length === 0) {
    return (
      <>
        {statsBar}
        <div className="text-center py-16 text-muted-foreground col-span-full">
          No tasks yet.{" "}
          <Link href="/tasks/new" className="text-blue-400 hover:text-blue-300 underline">
            Create your first task
          </Link>
        </div>
      </>
    );
  }

  if (viewMode === "table") {
    return (
      <>
        {statsBar}
        {filterBar && <div className="mb-3">{filterBar}</div>}
        <TaskTable
          tasks={visibleTasks}
          pinnedIds={pinnedIds}
          queuePositions={queuePositions}
          onPin={handlePin}
          onRunNow={handleRunNow}
        />
      </>
    );
  }

  return (
    <>
      {statsBar}
      {filterBar && <div className="mb-3">{filterBar}</div>}
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={visibleTasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
          <div className={viewMode === "grid" ? "grid grid-cols-1 sm:grid-cols-2 gap-2" : "flex flex-col gap-2"}>
            {visibleTasks.map((task) => (
              <TaskCard key={task.id} task={task} onDelete={handleDelete} onRetry={handleRetry} onResume={handleResume} onRunNow={handleRunNow} onToggle={handleToggle} onEditThrottled={handleEditThrottled} onMoveToTop={handleMoveToTop} onPin={handlePin} pinned={pinnedIds.has(task.id)} queuePosition={queuePositions.get(task.id)} compact={compactView || viewMode === "grid"} />
            ))}
            {visibleTasks.length === 0 && (
              <p className="text-center py-8 text-muted-foreground text-sm col-span-full">
                All tasks hidden by filters.
              </p>
            )}
          </div>
        </SortableContext>
      </DndContext>
    </>
  );
}
