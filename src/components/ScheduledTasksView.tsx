"use client";

// The recurring tasks on /tasks?tab=scheduled, built to stay manageable with dozens of
// schedules across many projects: search and filters (kept in the URL so Back and shared links
// work), a dense sortable table grouped by project (or how often, or not at all) with
// collapsible sections remembered per browser, a 7-day Agenda view, and bulk actions on what
// the filters show. Polls every 30 seconds, so new and deleted schedules appear without a
// reload. Pure logic: src/lib/schedule-list.ts, src/lib/cron-describe.ts,
// src/lib/schedule-projects.ts; loading: src/lib/recurring-schedules-store.ts.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  CalendarDays,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Flame,
  Layers,
  Pencil,
  PlayCircle,
  Power,
  PowerOff,
  Search,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { confirm } from "@/components/ui/confirm-dialog";
import { BulkEditScheduledModal } from "@/components/BulkEditScheduledModal";
import { BulkRunNowModal } from "@/components/BulkRunNowModal";
import { ScheduleTable } from "@/components/ScheduleTable";
import { ScheduleAgenda } from "@/components/ScheduleAgenda";
import { getAnalytics } from "@/components/WebAnalytics";
import { beginDelete, endDelete } from "@/lib/delete-lock";
import {
  EMPTY_SCHEDULE_FILTERS,
  SCHEDULE_GROUP_LABELS,
  buildAgenda,
  filterSchedules,
  groupSchedules,
  hasActiveFilters,
  needsAttention,
  nextRunAt,
  nextScheduleSort,
  parseScheduleUrlState,
  scheduleProjects,
  selectionState,
  serializeScheduleUrlState,
  sortSchedules,
  toggleSelection,
  visibleSelection,
  type ScheduleFilters,
  type ScheduleGroup,
  type ScheduleSortColumn,
  type ScheduleUrlState,
  type ScheduleView,
} from "@/lib/schedule-list";
import type { RecurringSchedulesData, ScheduleTemplate } from "@/lib/recurring-schedules-store";

const POLL_MS = 30_000;

// ── Collapsed groups, remembered per browser ─────────────────────────────────────────────

const COLLAPSED_KEY = "scheduled-tasks-collapsed-groups";
const COLLAPSED_EVENT = "scheduled-tasks-collapsed-change";

function subscribeCollapsed(cb: () => void) {
  window.addEventListener(COLLAPSED_EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(COLLAPSED_EVENT, cb);
    window.removeEventListener("storage", cb);
  };
}

function readCollapsed(): string {
  try {
    return localStorage.getItem(COLLAPSED_KEY) ?? "[]";
  } catch {
    return "[]";
  }
}

function writeCollapsed(keys: Set<string>) {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...keys]));
  } catch { /* ignore */ }
  window.dispatchEvent(new Event(COLLAPSED_EVENT));
}

function parseCollapsed(raw: string): Set<string> {
  try {
    const v = JSON.parse(raw);
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

// ── Small controls ───────────────────────────────────────────────────────────────────────

function ViewSwitch({ value, onChange }: { value: ScheduleView; onChange: (v: ScheduleView) => void }) {
  const options: { v: ScheduleView; label: string; Icon: typeof Table2 }[] = [
    { v: "table", label: "Table", Icon: Table2 },
    { v: "agenda", label: "Agenda", Icon: CalendarDays },
  ];
  return (
    <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border p-0.5" role="group" aria-label="View">
      {options.map(({ v, label, Icon }) => (
        <button
          key={v}
          type="button"
          onClick={() => onChange(v)}
          aria-pressed={value === v}
          title={v === "agenda" ? "Runs coming up in the next 7 days" : "All schedules in a table"}
          className={`inline-flex touch:min-h-10 items-center gap-1 rounded-md px-2 py-1 touch:px-3 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
            value === v ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Icon className="size-3.5" aria-hidden="true" />
          {label}
        </button>
      ))}
    </div>
  );
}

function FilterMenu<T extends string>({
  label,
  activeLabel,
  value,
  options,
  onChange,
  menuLabel,
}: {
  label: string;
  activeLabel: string | null;
  value: T;
  options: { value: T; label: string; count?: number }[];
  onChange: (v: T) => void;
  menuLabel: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={buttonVariants({ variant: activeLabel ? "secondary" : "outline", size: "sm" }) + " max-w-56"}
        aria-label={activeLabel ? `${label}: ${activeLabel}` : label}
      >
        <span className="truncate">{activeLabel ? `${label}: ${activeLabel}` : label}</span>
        <ChevronDown className="size-3 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{menuLabel}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as T)}>
            {options.map((o) => (
              <DropdownMenuRadioItem key={o.value} value={o.value}>
                <span className="flex-1 truncate">{o.label}</span>
                {o.count !== undefined && <span className="text-xs text-muted-foreground tabular-nums">{o.count}</span>}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ── The view ─────────────────────────────────────────────────────────────────────────────

export function ScheduledTasksView({ initial, renderedAt }: { initial: RecurringSchedulesData; renderedAt: string }) {
  const [data, setData] = useState(initial);
  // A server re-render (router.refresh) brings fresh props: adopt them.
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial !== prevInitial) {
    setPrevInitial(initial);
    setData(initial);
  }
  const [now, setNow] = useState(() => new Date(renderedAt));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [runningHailMary, setRunningHailMary] = useState(false);
  const [showBulkEdit, setShowBulkEdit] = useState(false);
  const [showBulkRun, setShowBulkRun] = useState(false);

  // ── URL state ──
  const searchParams = useSearchParams();
  const urlState = useMemo(() => parseScheduleUrlState(searchParams), [searchParams]);
  const { filters, group, sort, view } = urlState;
  // The search box updates as you type; the URL follows (replaceState, so typing doesn't fill
  // the history), and Back puts the box back to what the URL says.
  const [query, setQuery] = useState(filters.q);
  useEffect(() => {
    const onPop = () => setQuery(new URLSearchParams(window.location.search).get("q") ?? "");
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const writeUrl = useCallback((next: ScheduleUrlState, mode: "push" | "replace") => {
    const qs = serializeScheduleUrlState(next, new URLSearchParams(window.location.search));
    const url = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
    if (mode === "push") window.history.pushState(null, "", url);
    else window.history.replaceState(null, "", url);
  }, []);

  const currentState = useCallback((): ScheduleUrlState => ({ ...urlState, filters: { ...urlState.filters, q: query } }), [urlState, query]);
  const setFilters = (patch: Partial<ScheduleFilters>) => writeUrl({ ...currentState(), filters: { ...currentState().filters, ...patch } }, "push");
  const setGroup = (g: ScheduleGroup) => writeUrl({ ...currentState(), group: g }, "push");
  const setView = (v: ScheduleView) => writeUrl({ ...currentState(), view: v }, "push");
  const onSort = (column: ScheduleSortColumn) => writeUrl({ ...currentState(), sort: nextScheduleSort(sort, column) }, "replace");
  const onQuery = (q: string) => {
    setQuery(q);
    writeUrl({ ...urlState, filters: { ...urlState.filters, q } }, "replace");
  };
  const clearFilters = () => {
    setQuery("");
    writeUrl({ ...urlState, filters: EMPTY_SCHEDULE_FILTERS }, "push");
  };

  // ── Collapsed sections ──
  const collapsedRaw = useSyncExternalStore(subscribeCollapsed, readCollapsed, () => "[]");
  const collapsed = useMemo(() => parseCollapsed(collapsedRaw), [collapsedRaw]);
  const toggleSection = (key: string) => {
    const next = new Set(collapsed);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    writeCollapsed(next);
  };

  // ── Live data ──
  const reload = useCallback(async () => {
    try {
      const res = await fetch("/api/tasks?type=recurring-schedules", { cache: "no-store" });
      if (!res.ok) return;
      const fresh = (await res.json()) as RecurringSchedulesData;
      setData(fresh);
      // Forget selections of schedules that no longer exist.
      setSelected((prev) => {
        const ids = new Set(fresh.templates.map((t) => t.id));
        const next = new Set([...prev].filter((id) => ids.has(id)));
        return next.size === prev.size ? prev : next;
      });
    } catch { /* keep what we have */ }
  }, []);

  useEffect(() => {
    const tick = () => {
      setNow(new Date());
      void reload();
    };
    const interval = setInterval(tick, POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload]);

  // ── Derived rows ──
  const { templates, timeZone } = data;
  const effectiveFilters = useMemo(() => ({ ...filters, q: query }), [filters, query]);
  const nextRuns = useMemo(() => new Map(templates.map((t) => [t.id, nextRunAt(t, timeZone)])), [templates, timeZone]);
  const nextOf = useCallback((t: { id: string }) => nextRuns.get(t.id) ?? null, [nextRuns]);
  const filtered = useMemo(() => filterSchedules(templates, effectiveFilters), [templates, effectiveFilters]);
  const sections = useMemo(() => groupSchedules(sortSchedules(filtered, sort, nextOf), group, nextOf), [filtered, sort, group, nextOf]);
  const nowMinute = Math.floor(now.getTime() / 60_000);
  const agenda = useMemo(
    () => (view === "agenda" ? buildAgenda(filtered, timeZone, new Date(nowMinute * 60_000)) : []),
    [view, filtered, timeZone, nowMinute],
  );
  const projects = useMemo(() => scheduleProjects(templates), [templates]);
  const visibleIds = useMemo(() => filtered.map((t) => t.id), [filtered]);
  // Bulk actions only ever touch rows the filters show.
  const selectedIds = useMemo(() => visibleSelection(selected, visibleIds), [selected, visibleIds]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allState = selectionState(selected, visibleIds);

  const enabledCount = templates.filter((t) => t.isEnabled).length;
  const hailMaryCount = templates.filter((t) => t.isHailMary && t.isEnabled).length;
  const attentionCount = templates.filter(needsAttention).length;
  const filtersOn = hasActiveFilters(effectiveFilters);

  // ── Actions ──
  const patchTemplates = (ids: string[], patch: Partial<ScheduleTemplate>) =>
    setData((d) => ({ ...d, templates: d.templates.map((t) => (ids.includes(t.id) ? { ...t, ...patch } : t)) }));
  const removeTemplates = (ids: Set<string>) => {
    setData((d) => ({ ...d, templates: d.templates.filter((t) => !ids.has(t.id)) }));
    setSelected((prev) => new Set([...prev].filter((id) => !ids.has(id))));
  };

  const handleToggle = async (id: string, enabled: boolean) => {
    patchTemplates([id], { isEnabled: enabled });
    try {
      const res = await fetch(`/api/tasks/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isEnabled: enabled }),
      });
      if (!res.ok) throw new Error();
      toast.success(enabled ? "Schedule switched on" : "Schedule switched off");
    } catch {
      patchTemplates([id], { isEnabled: !enabled });
      toast.error("Failed to update the schedule");
    }
  };

  const handleRunNow = async (id: string) => {
    try {
      const res = await fetch(`/api/tasks/${id}/run-now`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ count: 1 }),
      });
      if (!res.ok) throw new Error();
      toast.success("Run queued");
      void reload();
    } catch {
      toast.error("Failed to start the run");
    }
  };

  const handleDelete = async (id: string) => {
    const ok = await confirm({
      title: "Delete recurring task",
      description: "Delete this recurring task and all its runs? This cannot be undone.",
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!ok) return;
    beginDelete();
    try {
      const res = await fetch(`/api/tasks/${id}`, { method: "DELETE" });
      if (res.ok) removeTemplates(new Set([id]));
      else toast.error("Failed to delete the recurring task");
    } catch {
      toast.error("Failed to delete the recurring task");
    } finally {
      endDelete();
    }
  };

  const handleBulkRunNow = async (count: number) => {
    if (selectedIds.length === 0) return;
    setBusy(true);
    try {
      const res = await fetch("/api/tasks/bulk-run-now", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: selectedIds, count: Math.max(1, Math.min(count || 1, 50)) }),
      });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { count: number };
      getAnalytics()?.capture("task_action", { action: "bulk_run_now", count: data.count });
      toast.success(`${data.count} run${data.count !== 1 ? "s" : ""} queued`);
      setSelected(new Set());
      setShowBulkRun(false);
      void reload();
    } catch {
      toast.error("Failed to queue runs");
    } finally {
      setBusy(false);
    }
  };

  const handleBulkEnabled = async (isEnabled: boolean) => {
    if (selectedIds.length === 0) return;
    const ids = selectedIds;
    setBusy(true);
    try {
      const res = await fetch("/api/tasks/bulk-edit", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, isEnabled }),
      });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { updated: number };
      patchTemplates(ids, { isEnabled });
      toast.success(`${data.updated} schedule${data.updated !== 1 ? "s" : ""} switched ${isEnabled ? "on" : "off"}`);
      setSelected(new Set());
    } catch {
      toast.error("Failed to update schedules");
    } finally {
      setBusy(false);
    }
  };

  const handleBulkHailMary = async (isHailMary: boolean) => {
    if (selectedIds.length === 0) return;
    const ids = selectedIds;
    setBusy(true);
    try {
      const res = await fetch("/api/tasks/bulk-hail-mary", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, isHailMary }),
      });
      if (!res.ok) throw new Error();
      patchTemplates(ids, { isHailMary });
      toast.success(isHailMary ? `${ids.length} marked as Hail Mary` : `Hail Mary removed from ${ids.length}`);
      setSelected(new Set());
    } catch {
      toast.error("Failed to update schedules");
    } finally {
      setBusy(false);
    }
  };

  const handleBulkDelete = async () => {
    if (selectedIds.length === 0) return;
    const ids = selectedIds;
    const ok = await confirm({
      title: "Delete recurring tasks",
      description: `Delete ${ids.length} recurring task${ids.length !== 1 ? "s" : ""} and all their runs? This cannot be undone.`,
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!ok) return;
    setBusy(true);
    beginDelete();
    try {
      const results = await Promise.all(ids.map((id) => fetch(`/api/tasks/${id}`, { method: "DELETE" }).then((r) => ({ id, ok: r.ok })).catch(() => ({ id, ok: false }))));
      const deleted = new Set(results.filter((r) => r.ok).map((r) => r.id));
      removeTemplates(deleted);
      const failed = results.length - deleted.size;
      if (failed > 0) toast.error(`Failed to delete ${failed} task${failed !== 1 ? "s" : ""}`);
      else toast.success(`${deleted.size} task${deleted.size !== 1 ? "s" : ""} deleted`);
    } finally {
      setBusy(false);
      endDelete();
    }
  };

  const handleBulkEditSuccess = () => {
    setShowBulkEdit(false);
    setSelected(new Set());
    void reload();
  };

  const handleRunAllHailMary = async () => {
    setRunningHailMary(true);
    try {
      const res = await fetch("/api/tasks/bulk-hail-mary", { method: "POST" });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { count: number };
      if (data.count === 0) toast.info("No enabled Hail Mary tasks to run");
      else {
        getAnalytics()?.capture("task_action", { action: "hail_mary", count: data.count });
        toast.success(`${data.count} Hail Mary task instance${data.count !== 1 ? "s" : ""} queued`);
        void reload();
      }
    } catch {
      toast.error("Failed to run Hail Mary tasks");
    } finally {
      setRunningHailMary(false);
    }
  };

  // ── Render ──
  if (templates.length === 0) {
    return (
      <div className="py-16 text-center text-muted-foreground">
        No recurring tasks yet.{" "}
        <Link href="/tasks/new" className="text-primary underline underline-offset-4 hover:text-primary/80">
          Create a recurring task
        </Link>
      </div>
    );
  }

  const groupedTable = view === "table" && group !== "none";
  const allCollapsed = sections.length > 0 && sections.every((s) => collapsed.has(s.key));
  const setAllCollapsed = (value: boolean) => {
    const next = new Set(collapsed);
    for (const s of sections) {
      if (value) next.add(s.key);
      else next.delete(s.key);
    }
    writeCollapsed(next);
  };
  const projectOptions = [{ value: "", label: "All projects", count: templates.length }, ...projects.map((p) => ({ value: p.key, label: p.name, count: p.count }))];
  const activeProject = filters.project ? projects.find((p) => p.key === filters.project)?.name ?? "Unknown" : null;

  return (
    <section className="flex flex-col gap-3" aria-labelledby="recurring-heading">
      {showBulkEdit && (
        <BulkEditScheduledModal selectedIds={selectedIds} onClose={() => setShowBulkEdit(false)} onSuccess={handleBulkEditSuccess} />
      )}
      {showBulkRun && (
        <BulkRunNowModal selectedCount={selectedIds.length} running={busy} onClose={() => setShowBulkRun(false)} onConfirm={(count) => void handleBulkRunNow(count)} />
      )}

      {/* Heading row */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="recurring-heading" className="text-sm font-medium text-foreground">
          Recurring <span className="font-normal text-muted-foreground">· {enabledCount} of {templates.length} on</span>
        </h2>
        <span className="text-xs text-muted-foreground">Times are in {timeZone}, the server&apos;s time zone.</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {hailMaryCount > 0 && (
            <button
              type="button"
              disabled={runningHailMary}
              onClick={() => void handleRunAllHailMary()}
              className="flex touch:min-h-11 items-center gap-1.5 rounded text-xs font-medium text-orange-600 transition-colors hover:text-orange-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 dark:text-orange-400"
              title={`Run all ${hailMaryCount} Hail Mary task${hailMaryCount !== 1 ? "s" : ""} now`}
            >
              <Flame size={13} aria-hidden="true" />
              {runningHailMary ? "Running…" : `Run Hail Mary (${hailMaryCount})`}
            </button>
          )}
          <ViewSwitch value={view} onChange={setView} />
        </div>
      </div>

      {/* Search and filters */}
      <div className="flex flex-wrap items-center gap-2" role="search">
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <label htmlFor="schedule-search" className="sr-only">Search schedules by name</label>
          <Input
            id="schedule-search"
            type="search"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            placeholder="Search schedules…"
            className="pl-8"
            autoComplete="off"
          />
        </div>
        <FilterMenu
          label="Project"
          menuLabel="Show project"
          activeLabel={activeProject}
          value={filters.project ?? ""}
          options={projectOptions}
          onChange={(v) => setFilters({ project: v || null })}
        />
        <FilterMenu
          label="Status"
          menuLabel="Show schedules that are"
          activeLabel={filters.state === "all" ? null : filters.state === "on" ? "On" : "Off"}
          value={filters.state}
          options={[
            { value: "all", label: "On and off" },
            { value: "on", label: "On", count: enabledCount },
            { value: "off", label: "Off", count: templates.length - enabledCount },
          ]}
          onChange={(v) => setFilters({ state: v })}
        />
        <button
          type="button"
          aria-pressed={filters.attention}
          onClick={() => setFilters({ attention: !filters.attention })}
          title="Latest run failed or is waiting for approval"
          className={`${buttonVariants({ variant: filters.attention ? "secondary" : "outline", size: "sm" })} ${attentionCount > 0 && !filters.attention ? "text-status-needs" : ""}`}
        >
          <AlertTriangle className="size-3.5" aria-hidden="true" />
          Needs attention
          <span className="tabular-nums opacity-70">{attentionCount}</span>
        </button>
        {view === "table" && (
          <FilterMenu
            label="Group"
            menuLabel="Group schedules by"
            activeLabel={SCHEDULE_GROUP_LABELS[group]}
            value={group}
            options={(["project", "frequency", "none"] as ScheduleGroup[]).map((g) => ({ value: g, label: SCHEDULE_GROUP_LABELS[g] }))}
            onChange={setGroup}
          />
        )}
        {filtersOn && (
          <button type="button" onClick={clearFilters} className={buttonVariants({ variant: "ghost", size: "sm" })}>
            <X className="size-3.5" aria-hidden="true" />
            Clear filters
          </button>
        )}
      </div>

      {/* Selection row (table) */}
      {view === "table" && filtered.length > 0 && (
        <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
          <label className="inline-flex touch:min-h-11 cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={allState === "all"}
              ref={(el) => { if (el) el.indeterminate = allState === "some"; }}
              onChange={() => setSelected((prev) => toggleSelection(prev, visibleIds))}
              className="size-4 cursor-pointer rounded accent-primary"
            />
            {filtersOn ? `Select all ${filtered.length} shown` : `Select all ${filtered.length}`}
          </label>
          {groupedTable && sections.length > 1 && (
            <button
              type="button"
              onClick={() => setAllCollapsed(!allCollapsed)}
              className="inline-flex touch:min-h-11 items-center gap-1 rounded hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {allCollapsed ? <ChevronsUpDown className="size-3.5" aria-hidden="true" /> : <ChevronsDownUp className="size-3.5" aria-hidden="true" />}
              {allCollapsed ? "Expand all" : "Collapse all"}
            </button>
          )}
          {filtersOn && <span className="tabular-nums">{filtered.length} of {templates.length} shown</span>}

          {selectedIds.length > 0 && (
            <div className="ml-auto flex items-center gap-2 rounded-lg border border-primary/20 bg-primary/5 px-2 py-1">
              <span className="text-sm font-medium text-foreground">{selectedIds.length} selected</span>
              <DropdownMenu>
                <DropdownMenuTrigger className={buttonVariants({ variant: "secondary", size: "sm" }) + " gap-1.5"} disabled={busy}>
                  <Layers className="size-3.5" aria-hidden="true" />
                  Actions
                  <ChevronDown className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-48">
                  <DropdownMenuItem onClick={() => setShowBulkRun(true)}>
                    <PlayCircle className="size-4" />
                    Run now…
                  </DropdownMenuItem>
                  {selectedIds.length === 1 ? (
                    <DropdownMenuItem render={<Link href={`/tasks/${selectedIds[0]}/edit`} />}>
                      <Pencil className="size-4" />
                      Edit
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem onClick={() => setShowBulkEdit(true)}>
                      <Pencil className="size-4" />
                      Edit…
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => void handleBulkEnabled(true)}>
                    <Power className="size-4 text-status-ok" />
                    Switch on
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleBulkEnabled(false)}>
                    <PowerOff className="size-4 text-muted-foreground" />
                    Switch off
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => void handleBulkHailMary(true)}>
                    <Flame className="size-4 text-orange-500" />
                    Mark as Hail Mary
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleBulkHailMary(false)}>
                    <Flame className="size-4 text-muted-foreground" />
                    Remove Hail Mary
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onClick={() => void handleBulkDelete()}>
                    <Trash2 className="size-4" />
                    Delete
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <button
                type="button"
                onClick={() => setSelected(new Set())}
                className="touch:min-h-10 touch:px-2 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border py-10 text-center text-sm text-muted-foreground">
          No schedules match these filters.{" "}
          <button type="button" onClick={clearFilters} className="touch:min-h-11 text-primary underline underline-offset-4">
            Clear filters
          </button>
        </div>
      ) : view === "agenda" ? (
        <ScheduleAgenda days={agenda} timeZone={timeZone} now={now} />
      ) : (
        <ScheduleTable
          sections={sections}
          group={group}
          sort={sort}
          onSort={onSort}
          collapsed={collapsed}
          onToggleSection={toggleSection}
          selected={selectedSet}
          onSelect={(ids) => setSelected((prev) => toggleSelection(prev, ids))}
          nextRuns={nextRuns}
          timeZone={timeZone}
          now={now}
          onToggle={(id, v) => void handleToggle(id, v)}
          onRunNow={(id) => void handleRunNow(id)}
          onDelete={(id) => void handleDelete(id)}
        />
      )}
    </section>
  );
}
