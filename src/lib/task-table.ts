// The /tasks "Table" layout: a dense, Jira-backlog-style table of tasks with one row per task,
// choosable columns and click-to-sort headers. Pure logic (columns, sorting, the saved
// preferences) lives here, unit-tested; the component is src/components/TaskTable.tsx.

import { normalizePriority, PRIORITY_LABELS, priorityWeight } from "./priority";

export const TABLE_COLUMNS = [
  { key: "key", label: "Key", sortable: true, defaultVisible: true },
  { key: "title", label: "Title", sortable: true, defaultVisible: true },
  { key: "repo", label: "Repo", sortable: true, defaultVisible: true },
  { key: "status", label: "Status", sortable: true, defaultVisible: true },
  { key: "priority", label: "Priority", sortable: true, defaultVisible: true },
  { key: "labels", label: "Labels", sortable: true, defaultVisible: true },
  { key: "workload", label: "Type", sortable: true, defaultVisible: false },
  { key: "provider", label: "Provider", sortable: true, defaultVisible: false },
  { key: "cost", label: "Cost", sortable: true, defaultVisible: false },
  { key: "created", label: "Created", sortable: true, defaultVisible: false },
  { key: "updated", label: "Updated", sortable: true, defaultVisible: true },
] as const;

export type TableColumnKey = (typeof TABLE_COLUMNS)[number]["key"];
export type SortDir = "asc" | "desc";
export interface TableSort { column: TableColumnKey; dir: SortDir }

export const DEFAULT_TABLE_COLUMNS: TableColumnKey[] = TABLE_COLUMNS.filter((c) => c.defaultVisible).map((c) => c.key);
const COLUMN_KEYS = new Set<string>(TABLE_COLUMNS.map((c) => c.key));

/** The minimal task shape the table needs (a subset of `Task`). */
export interface TableTask {
  id: string;
  title: string;
  status: string;
  priority: string;
  isEnabled: boolean;
  labels: string | null;
  workload?: string | null;
  estimatedCost: number | null;
  createdAt: string;
  updatedAt: string;
  repos: { alias: string }[];
  aiProvider?: { name: string } | null;
}

/** Saved visible columns (JSON array), in the canonical column order; defaults when unset or invalid. */
export function parseTableColumns(raw: string | null | undefined): TableColumnKey[] {
  if (!raw) return DEFAULT_TABLE_COLUMNS;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_TABLE_COLUMNS;
    const wanted = new Set(parsed.filter((v): v is string => typeof v === "string" && COLUMN_KEYS.has(v)));
    // The title is what a row *is*; never let it be switched off.
    wanted.add("title");
    return TABLE_COLUMNS.filter((c) => wanted.has(c.key)).map((c) => c.key);
  } catch {
    return DEFAULT_TABLE_COLUMNS;
  }
}

/** Toggles one column, keeping the canonical order. The title can't be hidden. */
export function toggleTableColumn(visible: TableColumnKey[], key: TableColumnKey): TableColumnKey[] {
  if (key === "title") return visible;
  const next = new Set(visible);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return TABLE_COLUMNS.filter((c) => next.has(c.key)).map((c) => c.key);
}

/** "asc:title" style string → sort, or null (= keep the list's own order). */
export function parseTableSort(raw: string | null | undefined): TableSort | null {
  if (!raw) return null;
  const [dir, column] = raw.split(":");
  if ((dir !== "asc" && dir !== "desc") || !column || !COLUMN_KEYS.has(column)) return null;
  return { column: column as TableColumnKey, dir };
}

export function serializeTableSort(sort: TableSort | null): string | null {
  return sort ? `${sort.dir}:${sort.column}` : null;
}

/**
 * Clicking a header cycles that column through its natural first direction, the other one,
 * then back to unsorted (the list's own order, which follows the Sort menu). Dates and cost
 * start descending (newest / priciest first), text ascending, priority highest first.
 */
export function nextTableSort(current: TableSort | null, column: TableColumnKey): TableSort | null {
  const first: SortDir = column === "updated" || column === "created" || column === "cost" || column === "priority" ? "desc" : "asc";
  if (!current || current.column !== column) return { column, dir: first };
  if (current.dir === first) return { column, dir: first === "asc" ? "desc" : "asc" };
  return null;
}

/** The task's labels, parsed from their JSON column. */
export function taskLabels(t: Pick<TableTask, "labels">): string[] {
  if (!t.labels) return [];
  try {
    const parsed: unknown = JSON.parse(t.labels);
    return Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === "string") : [];
  } catch {
    return [];
  }
}

/** A short, stable ticket-like key for a task (its id's tail), as Jira shows `PROJ-123`. */
export function taskKey(id: string): string {
  return id.slice(-6).toUpperCase();
}

function sortValue(t: TableTask, column: TableColumnKey): string | number | null {
  switch (column) {
    case "key": return taskKey(t.id);
    case "title": return t.title.toLowerCase();
    case "repo": return t.repos.map((r) => r.alias).sort().join(",").toLowerCase() || null;
    // Backlog (disabled, not yet run) reads as its own status in the table.
    case "status": return !t.isEnabled && t.status === "pending" ? "backlog" : t.status;
    case "priority": return priorityWeight(t.priority);
    case "labels": return taskLabels(t).sort().join(",").toLowerCase() || null;
    case "workload": return (t.workload || "coding").toLowerCase();
    case "provider": return t.aiProvider?.name?.toLowerCase() ?? null;
    case "cost": return t.estimatedCost;
    case "created": return new Date(t.createdAt).getTime();
    case "updated": return new Date(t.updatedAt).getTime();
  }
}

/**
 * Sorts by a column, stably (ties keep the incoming order, i.e. the list's own sort). Empty
 * values (no repo, no labels, no cost yet) always go last, whichever the direction.
 */
export function sortTableTasks<T extends TableTask>(tasks: T[], sort: TableSort | null): T[] {
  if (!sort) return tasks;
  const sign = sort.dir === "asc" ? 1 : -1;
  return tasks
    .map((task, index) => ({ task, index, value: sortValue(task, sort.column) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) {
        if (a.value === b.value) return a.index - b.index;
        return a.value === null ? 1 : -1;
      }
      const diff = typeof a.value === "number" && typeof b.value === "number"
        ? a.value - b.value
        : String(a.value).localeCompare(String(b.value));
      return diff !== 0 ? diff * sign : a.index - b.index;
    })
    .map((e) => e.task);
}

export const TABLE_GROUPS = ["none", "repo", "status", "priority"] as const;
export type TableGroup = (typeof TABLE_GROUPS)[number];

export function parseTableGroup(raw: string | null | undefined): TableGroup {
  return (TABLE_GROUPS as readonly string[]).includes(raw ?? "") ? (raw as TableGroup) : "none";
}

/** Display status: a disabled task that hasn't run yet is "backlog". */
export function tableStatus(t: Pick<TableTask, "status" | "isEnabled">): string {
  return !t.isEnabled && t.status === "pending" ? "backlog" : t.status;
}

const STATUS_GROUP_ORDER = ["running", "awaiting_approval", "pending", "paused", "throttled", "backlog", "failed", "timedout", "killed", "no_changes", "completed"];

/**
 * Splits already-sorted rows into sections, like a Jira backlog's swimlanes. Rows keep their
 * order inside a section. A task in several repos is listed under each of them. Sections are
 * ordered by repo name, by workflow (active work first, finished last) or by priority
 * (highest first), with "No repo" last.
 */
export function groupTableTasks<T extends TableTask>(tasks: T[], group: TableGroup): { key: string; label: string; tasks: T[] }[] {
  if (group === "none") return [{ key: "all", label: "All tasks", tasks }];
  const sections = new Map<string, T[]>();
  const add = (key: string, t: T) => {
    const list = sections.get(key);
    if (list) list.push(t);
    else sections.set(key, [t]);
  };
  for (const t of tasks) {
    if (group === "repo") {
      if (t.repos.length === 0) add("", t);
      else for (const alias of new Set(t.repos.map((r) => r.alias))) add(alias, t);
    } else if (group === "status") {
      add(tableStatus(t), t);
    } else {
      add(String(priorityWeight(t.priority)), t);
    }
  }
  const keys = [...sections.keys()];
  if (group === "repo") keys.sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  else if (group === "status") {
    const rank = (s: string) => { const i = STATUS_GROUP_ORDER.indexOf(s); return i === -1 ? STATUS_GROUP_ORDER.length : i; };
    keys.sort((a, b) => rank(a) - rank(b));
  } else keys.sort((a, b) => Number(b) - Number(a));
  return keys.map((key) => {
    const rows = sections.get(key)!;
    const label =
      group === "repo" ? (key || "No repo") :
      group === "status" ? key.replace(/_/g, " ") :
      rows[0].priority ? normalizeLabel(rows[0].priority) : "Normal";
    return { key, label, tasks: rows };
  });
}

function normalizeLabel(priority: string): string {
  return PRIORITY_LABELS[normalizePriority(priority)];
}
