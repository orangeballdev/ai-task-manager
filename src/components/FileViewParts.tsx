"use client";

// Shared bits of the Finder-style Files views (FolderBrowser): the
// icons/list toggle, the list view's sortable column header and the container that lays the
// items out as a grid of tiles or as rows.
import { ArrowDown, ArrowUp, LayoutGrid, LayoutList } from "lucide-react";
import { cn } from "@/lib/utils";
import type { FileSort, FileSortKey } from "@/lib/file-sort";
import { setFilesViewMode, type FilesViewMode } from "@/lib/use-layout-preferences";

/** Column template shared by the header and every row, so they line up. */
export function fileListGrid(compact: boolean): string {
  return compact
    ? "grid grid-cols-[minmax(0,1fr)_4.5rem]"
    : "grid grid-cols-[minmax(0,1fr)_10.5rem_10.5rem_5rem_9rem]";
}

export function ViewModeToggle({ view }: { view: FilesViewMode }) {
  const option = (mode: FilesViewMode, label: string, Icon: typeof LayoutGrid) => (
    <button
      type="button"
      onClick={() => setFilesViewMode(mode)}
      aria-pressed={view === mode}
      title={label}
      aria-label={label}
      className={cn(
        "flex items-center justify-center h-7 w-8 touch:size-11 transition-colors",
        view === mode ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground hover:bg-muted/50",
      )}
    >
      <Icon className="size-3.5" />
    </button>
  );
  return (
    <div className="flex items-center rounded-md border border-border overflow-hidden shrink-0 divide-x divide-border" role="group" aria-label="View">
      {option("icons", "Icon view", LayoutGrid)}
      {option("list", "List view", LayoutList)}
    </div>
  );
}

const COLUMNS: { key: FileSortKey; label: string; align?: "right"; wide?: boolean }[] = [
  { key: "name", label: "Name" },
  { key: "modified", label: "Date Modified", wide: true },
  { key: "accessed", label: "Last Accessed", wide: true },
  { key: "size", label: "Size", align: "right" },
  { key: "kind", label: "Kind", wide: true },
];

export function FileListHeader({
  sort,
  onSort,
  compact,
  modifiedLabel = "Date Modified",
}: {
  sort: FileSort | null;
  onSort?: (key: FileSortKey) => void;
  /** Phone layout: only Name and Size. */
  compact: boolean;
  modifiedLabel?: string;
}) {
  return (
    <div
      className={cn(
        fileListGrid(compact),
        "pr-2 touch:pl-10 touch:pr-12",
        // The list sits in a scroll container with 1rem of padding (FolderBrowser's `p-4`, which
        // FileEntriesView cancels with `-mt-4`). Sticking at `-top-4` pins the header to the
        // scroller's very top edge — at `top-0` it stuck 1rem lower and rows showed through the
        // gap above it. Opaque and above the rows so nothing bleeds through while scrolling.
        "sticky -top-4 z-20 items-center gap-3 pl-7 py-2 mb-1 border-b border-border bg-card text-xs text-muted-foreground font-medium",
      )}
    >
      {COLUMNS.filter((c) => !compact || !c.wide).map((c) => {
        const active = sort?.key === c.key;
        const label = c.key === "modified" ? modifiedLabel : c.label;
        const content = (
          <>
            <span className="truncate">{label}</span>
            {active && (sort.dir === "asc" ? <ArrowUp className="size-3 shrink-0" /> : <ArrowDown className="size-3 shrink-0" />)}
          </>
        );
        return onSort ? (
          <button
            key={c.key}
            type="button"
            title={`Sort by ${label.toLowerCase()}`}
            onClick={() => onSort(c.key)}
            className={cn(
              "flex items-center gap-1 min-w-0 hover:text-foreground transition-colors touch:min-h-9",
              c.align === "right" && "justify-end",
              active && "text-foreground",
            )}
          >
            {content}
          </button>
        ) : (
          <span key={c.key} className={cn("flex items-center gap-1 min-w-0", c.align === "right" && "justify-end")}>
            {content}
          </span>
        );
      })}
    </div>
  );
}

/** Lays its children out as icon tiles or as list rows (with a column header). */
export function FileEntriesView({
  view,
  sort,
  onSort,
  compact,
  modifiedLabel,
  children,
}: {
  view: FilesViewMode;
  sort: FileSort | null;
  onSort?: (key: FileSortKey) => void;
  compact: boolean;
  modifiedLabel?: string;
  children: React.ReactNode;
}) {
  if (view === "list") {
    return (
      <div className="flex flex-col -mt-4 -mx-1">
        <FileListHeader sort={sort} onSort={onSort} compact={compact} modifiedLabel={modifiedLabel} />
        <div className="flex flex-col">{children}</div>
      </div>
    );
  }
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(105px,1fr))] sm:grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-2 sm:gap-3">
      {children}
    </div>
  );
}
