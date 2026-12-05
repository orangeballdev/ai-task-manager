"use client";
import { useSyncExternalStore } from "react";

/** How /tasks lays its tasks out: stacked cards, a card grid, or a dense table (src/components/TaskTable.tsx). */
export type ViewMode = "list" | "grid" | "table";
export type FilesViewMode = "list" | "icons";

const VIEW_MODE_KEY = "tasks-view-mode";
const COMPACT_KEY = "task-list-compact";
const FILES_VIEW_MODE_KEY = "files-view-mode";
const KANBAN_COLLAPSED_KEY = "kanban-collapsed-columns";
const CHANGE_EVENT = "layout-preferences-change";

function emitChange() {
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(callback: () => void) {
  window.addEventListener(CHANGE_EVENT, callback);
  // Keep tabs/windows in sync when the preference changes elsewhere.
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

export function getViewMode(): ViewMode {
  if (typeof window === "undefined") return "list";
  const saved = localStorage.getItem(VIEW_MODE_KEY);
  return saved === "grid" || saved === "table" ? saved : "list";
}

export function getCompactView(): boolean {
  if (typeof window === "undefined") return false;
  return localStorage.getItem(COMPACT_KEY) === "true";
}

export function setViewMode(mode: ViewMode): void {
  try {
    localStorage.setItem(VIEW_MODE_KEY, mode);
  } catch { /* ignore */ }
  emitChange();
}

export function setCompactView(value: boolean): void {
  try {
    localStorage.setItem(COMPACT_KEY, String(value));
  } catch { /* ignore */ }
  emitChange();
}

/** The saved files view, or `fallback` when none has been chosen yet. */
export function getFilesViewMode(fallback: FilesViewMode = "list"): FilesViewMode {
  if (typeof window === "undefined") return fallback;
  const saved = localStorage.getItem(FILES_VIEW_MODE_KEY);
  return saved === "icons" || saved === "list" ? saved : fallback;
}

export function setFilesViewMode(mode: FilesViewMode): void {
  try {
    localStorage.setItem(FILES_VIEW_MODE_KEY, mode);
  } catch { /* ignore */ }
  emitChange();
}

/** Reactive read of the list/grid/table layout preference. */
export function useViewMode(): ViewMode {
  return useSyncExternalStore(subscribe, getViewMode, () => "list");
}

/** Reactive read of the compact/comfortable card density preference. */
export function useCompactView(): boolean {
  return useSyncExternalStore(subscribe, getCompactView, () => false);
}

/**
 * Reactive read of the files list/icons view preference (shared by the Files page, task
 * workspaces and Settings → Layout). `fallback` is used until the user picks one: the Files
 * page opens in icons like Finder, workspaces in a list.
 */
export function useFilesViewMode(fallback: FilesViewMode = "list"): FilesViewMode {
  return useSyncExternalStore(subscribe, () => getFilesViewMode(fallback), () => fallback);
}

const EMPTY_COLLAPSED: string[] = [];

let cachedRaw: string | null = null;
let cachedColumns: string[] = EMPTY_COLLAPSED;

// useSyncExternalStore compares snapshots by reference, so this must return the
// same array instance when the underlying localStorage value hasn't changed —
// otherwise React sees a "new" snapshot every render and loops forever (error #185).
function getCollapsedKanbanColumns(): string[] {
  if (typeof window === "undefined") return EMPTY_COLLAPSED;
  const raw = localStorage.getItem(KANBAN_COLLAPSED_KEY);
  if (raw === cachedRaw) return cachedColumns;
  cachedRaw = raw;
  try {
    if (!raw) {
      cachedColumns = EMPTY_COLLAPSED;
    } else {
      const parsed = JSON.parse(raw);
      cachedColumns = Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : EMPTY_COLLAPSED;
    }
  } catch {
    cachedColumns = EMPTY_COLLAPSED;
  }
  return cachedColumns;
}

function setCollapsedKanbanColumns(keys: string[]): void {
  try {
    localStorage.setItem(KANBAN_COLLAPSED_KEY, JSON.stringify(keys));
  } catch { /* ignore */ }
  emitChange();
}

/**
 * Reactive read of which kanban swim lanes (columns) are collapsed, persisted to
 * localStorage so the board remembers the layout next time it's viewed.
 */
export function useCollapsedKanbanColumns(): string[] {
  return useSyncExternalStore(subscribe, getCollapsedKanbanColumns, () => EMPTY_COLLAPSED);
}

/** Toggle a kanban column's collapsed state and persist it. */
export function toggleKanbanColumnCollapsed(key: string): void {
  const current = getCollapsedKanbanColumns();
  const next = current.includes(key) ? current.filter((k) => k !== key) : [...current, key];
  setCollapsedKanbanColumns(next);
}

const FILES_SORT_KEY = "files-sort";

function getFilesSortRaw(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(FILES_SORT_KEY);
}

/**
 * Reactive read of the Files page's sort order, as stored ("name:asc", "size:desc", …; null =
 * the server's order). Parse it with `parseFileSort()` from src/lib/file-sort.ts.
 */
export function useFilesSortRaw(): string | null {
  return useSyncExternalStore(subscribe, getFilesSortRaw, () => null);
}

export function setFilesSort(sort: { key: string; dir: string } | null): void {
  try {
    if (sort) localStorage.setItem(FILES_SORT_KEY, `${sort.key}:${sort.dir}`);
    else localStorage.removeItem(FILES_SORT_KEY);
  } catch { /* ignore */ }
  emitChange();
}

const TABLE_COLUMNS_KEY = "task-table-columns";
const TABLE_SORT_KEY = "task-table-sort";

function readKey(key: string): string | null {
  if (typeof window === "undefined") return null;
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeKey(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* ignore */ }
  emitChange();
}

/** Reactive read of the task table's visible columns, as stored (parse with parseTableColumns()). */
export function useTableColumnsRaw(): string | null {
  return useSyncExternalStore(subscribe, () => readKey(TABLE_COLUMNS_KEY), () => null);
}

export function setTableColumns(columns: string[]): void {
  writeKey(TABLE_COLUMNS_KEY, JSON.stringify(columns));
}

/** Reactive read of the task table's header sort, as stored (parse with parseTableSort()). */
export function useTableSortRaw(): string | null {
  return useSyncExternalStore(subscribe, () => readKey(TABLE_SORT_KEY), () => null);
}

export function setTableSort(raw: string | null): void {
  writeKey(TABLE_SORT_KEY, raw);
}

const TABLE_GROUP_KEY = "task-table-group";

/** Reactive read of the task table's grouping, as stored (parse with parseTableGroup()). */
export function useTableGroupRaw(): string | null {
  return useSyncExternalStore(subscribe, () => readKey(TABLE_GROUP_KEY), () => null);
}

export function setTableGroup(group: string): void {
  writeKey(TABLE_GROUP_KEY, group === "none" ? null : group);
}
