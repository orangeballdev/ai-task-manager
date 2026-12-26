"use client";

// The /tasks "Table" layout: one dense row per task, like a Jira backlog list — for scanning a
// long backlog by repo, status, priority and labels. Rows arrive already filtered and ordered
// by TaskList (its filters and Sort menu still apply); clicking a header re-sorts by that
// column, "Group by" splits rows into collapsible sections, and "Columns" picks what's shown.
// Pure logic: src/lib/task-table.ts.
import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Columns3, GitFork, Layers, PlayCircle, Star, Tag } from "lucide-react";
import { StatusBadge } from "@/components/StatusBadge";
import { NeedsAttentionBadge } from "@/components/NeedsAttentionBadge";
import { PriorityBadge } from "@/components/PriorityBadge";
import { buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { getDisplayStatus, type Task } from "@/lib/types";
import { formatCost } from "@/lib/token-cost";
import { DEFAULT_PRIORITY, normalizePriority } from "@/lib/priority";
import { workloadBadge } from "@/lib/workloads";
import {
  TABLE_COLUMNS,
  groupTableTasks,
  nextTableSort,
  parseTableColumns,
  parseTableGroup,
  parseTableSort,
  serializeTableSort,
  sortTableTasks,
  taskKey,
  taskLabels,
  toggleTableColumn,
  type TableColumnKey,
  type TableGroup,
} from "@/lib/task-table";
import {
  setTableColumns,
  setTableGroup,
  setTableSort,
  useTableColumnsRaw,
  useTableGroupRaw,
  useTableSortRaw,
} from "@/lib/use-layout-preferences";
import { EmptyValue } from "@/components/EmptyValue";

const GROUP_LABELS: Record<TableGroup, string> = { none: "None", repo: "Repo", status: "Status", priority: "Priority" };

// Column widths: the title takes what's left; everything else stays narrow so a backlog of
// hundreds of rows reads at a glance.
const COLUMN_CLASS: Record<TableColumnKey, string> = {
  key: "w-24",
  title: "min-w-[16rem]",
  repo: "w-40",
  status: "w-32",
  priority: "w-24",
  labels: "w-44",
  workload: "w-24",
  provider: "w-32",
  cost: "w-20 text-right",
  created: "w-24",
  updated: "w-24",
};

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function Cell({ task, column, pinned, queuePosition }: { task: Task; column: TableColumnKey; pinned: boolean; queuePosition?: number }) {
  switch (column) {
    case "key":
      return (
        <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground" title={task.id}>
          {pinned && <Star className="size-3 fill-yellow-400 text-yellow-400" />}
          {taskKey(task.id)}
        </span>
      );
    case "title":
      return (
        <Link
          href={`/tasks/${task.id}?from=list`}
          className="block truncate font-medium text-foreground hover:underline"
          title={task.title}
          onClick={(e) => e.stopPropagation()}
        >
          {task.title}
        </Link>
      );
    case "repo":
      return task.repos.length === 0 ? (
        <span className="text-muted-foreground/50"><EmptyValue /></span>
      ) : (
        <span className="flex flex-col gap-0.5 min-w-0">
          {task.repos.map((r) => (
            <span key={r.id} className="inline-flex items-center gap-1 text-xs text-muted-foreground min-w-0" title={r.url}>
              <GitFork className="size-3 shrink-0" />
              <span className="truncate">{r.alias}</span>
            </span>
          ))}
        </span>
      );
    case "status":
      return (
        <span className="inline-flex items-center gap-1.5">
          <StatusBadge status={getDisplayStatus(task)} />
          <NeedsAttentionBadge task={task} />
          {queuePosition !== undefined && (
            <span className="text-xs text-muted-foreground tabular-nums" title="Position in the run queue">#{queuePosition}</span>
          )}
        </span>
      );
    case "priority":
      // The badge hides the default priority; a table column should still say it.
      return normalizePriority(task.priority) === DEFAULT_PRIORITY
        ? <span className="text-xs text-muted-foreground">Normal</span>
        : <PriorityBadge priority={task.priority} />;
    case "labels": {
      const labels = taskLabels(task);
      if (labels.length === 0) return <span className="text-muted-foreground/50"><EmptyValue /></span>;
      return (
        <span className="flex flex-wrap gap-1">
          {labels.map((l) => (
            <span key={l} className="inline-flex items-center gap-1 text-xs bg-primary/10 text-primary/80 px-1.5 py-0.5 rounded-full border border-primary/20">
              <Tag className="size-2.5 shrink-0" />
              {l}
            </span>
          ))}
        </span>
      );
    }
    case "workload":
      return <span className="text-xs text-muted-foreground">{workloadBadge(task.workload) ?? "Coding"}</span>;
    case "provider":
      return <span className="text-xs text-muted-foreground truncate block">{task.aiProvider?.name ?? <EmptyValue />}</span>;
    case "cost":
      return (
        <span className="text-xs text-muted-foreground tabular-nums">
          {task.estimatedCost != null && task.estimatedCost > 0 ? formatCost(task.estimatedCost) : <EmptyValue />}
        </span>
      );
    case "created":
      return <span className="text-xs text-muted-foreground" title={new Date(task.createdAt).toLocaleString()}>{shortDate(task.createdAt)}</span>;
    case "updated":
      return <span className="text-xs text-muted-foreground" title={new Date(task.updatedAt).toLocaleString()}>{shortDate(task.updatedAt)}</span>;
  }
}

export function TaskTable({
  tasks,
  pinnedIds,
  queuePositions,
  onPin,
  onRunNow,
}: {
  tasks: Task[];
  pinnedIds: Set<string>;
  queuePositions: Map<string, number>;
  onPin: (id: string) => void;
  onRunNow: (id: string) => void;
}) {
  const router = useRouter();
  const columnsRaw = useTableColumnsRaw();
  const sortRaw = useTableSortRaw();
  const groupRaw = useTableGroupRaw();
  const columns = useMemo(() => parseTableColumns(columnsRaw), [columnsRaw]);
  const sort = useMemo(() => parseTableSort(sortRaw), [sortRaw]);
  const group = parseTableGroup(groupRaw);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const sections = useMemo(() => groupTableTasks(sortTableTasks(tasks, sort), group), [tasks, sort, group]);
  const columnDefs = TABLE_COLUMNS.filter((c) => columns.includes(c.key));

  const toggleSection = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const toolbar = (
    <div className="flex items-center justify-end gap-2 mb-2">
      <DropdownMenu>
        <DropdownMenuTrigger className={buttonVariants({ variant: group !== "none" ? "secondary" : "ghost", size: "sm" })}>
          <Layers className="size-3.5" />
          {group !== "none" ? `Group: ${GROUP_LABELS[group]}` : "Group by"}
          <ChevronDown className="size-3" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Group rows by</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={group} onValueChange={(v) => setTableGroup(String(v))}>
              {(Object.keys(GROUP_LABELS) as TableGroup[]).map((g) => (
                <DropdownMenuRadioItem key={g} value={g}>{GROUP_LABELS[g]}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger className={buttonVariants({ variant: "ghost", size: "sm" })}>
          <Columns3 className="size-3.5" />
          Columns
          <ChevronDown className="size-3" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Show columns</DropdownMenuLabel>
            {TABLE_COLUMNS.map((c) => (
              <DropdownMenuCheckboxItem
                key={c.key}
                checked={columns.includes(c.key)}
                disabled={c.key === "title"}
                onCheckedChange={() => setTableColumns(toggleTableColumn(columns, c.key))}
              >
                {c.label}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  if (tasks.length === 0) {
    return (
      <>
        {toolbar}
        <p className="text-center py-8 text-muted-foreground text-sm">All tasks hidden by filters.</p>
      </>
    );
  }

  return (
    <>
      {toolbar}
      <div className="w-full overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-sm border-collapse">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr className="border-b border-border">
              {columnDefs.map((c) => {
                const dir = sort && sort.column === c.key ? sort.dir : null;
                return (
                  <th
                    key={c.key}
                    scope="col"
                    aria-sort={dir ? (dir === "asc" ? "ascending" : "descending") : undefined}
                    className={`px-3 py-2 touch:py-0 text-left font-medium whitespace-nowrap ${COLUMN_CLASS[c.key]}`}
                  >
                    <button
                      type="button"
                      onClick={() => setTableSort(serializeTableSort(nextTableSort(sort, c.key)))}
                      className={`inline-flex touch:min-h-11 items-center gap-1 hover:text-foreground transition-colors ${dir ? "text-foreground" : ""}`}
                      title={`Sort by ${c.label.toLowerCase()}`}
                    >
                      {c.label}
                      {dir && (dir === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
                    </button>
                  </th>
                );
              })}
              <th scope="col" className="w-16 px-2 py-2"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          {sections.map((section) => {
            const isCollapsed = collapsed.has(section.key);
            return (
              <tbody key={section.key}>
                {group !== "none" && (
                  <tr className="border-b border-border bg-muted/20">
                    <td colSpan={columnDefs.length + 1} className="px-3 py-1.5">
                      <button
                        type="button"
                        onClick={() => toggleSection(section.key)}
                        className="inline-flex touch:min-h-10 items-center gap-1.5 text-xs font-medium text-foreground capitalize"
                        aria-expanded={!isCollapsed}
                      >
                        {isCollapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                        {section.label}
                        <span className="text-muted-foreground font-normal tabular-nums">{section.tasks.length}</span>
                      </button>
                    </td>
                  </tr>
                )}
                {!isCollapsed && section.tasks.map((task) => {
                  const pinned = pinnedIds.has(task.id);
                  const isBacklog = !task.isEnabled && task.status === "pending";
                  return (
                    <tr
                      key={task.id}
                      onClick={(e) => {
                        // Let modifier-clicks open the title link in a new tab as usual.
                        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                        router.push(`/tasks/${task.id}?from=list`);
                      }}
                      className={`group border-b border-border/60 last:border-b-0 hover:bg-muted/30 cursor-pointer ${!task.isEnabled ? "text-muted-foreground" : ""}`}
                    >
                      {columnDefs.map((c) => (
                        <td key={c.key} className={`px-3 py-2 align-middle ${COLUMN_CLASS[c.key]} ${c.key === "title" ? "max-w-0 w-full" : ""}`}>
                          <Cell task={task} column={c.key} pinned={pinned} queuePosition={queuePositions.get(task.id)} />
                        </td>
                      ))}
                      <td className="px-2 py-2 touch:py-0 align-middle" onClick={(e) => e.stopPropagation()}>
                        <span className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 touch:opacity-100 transition-opacity">
                          {isBacklog && (
                            <button
                              type="button"
                              onClick={() => onRunNow(task.id)}
                              className="p-1 touch:p-[15px] rounded text-muted-foreground hover:text-foreground hover:bg-muted"
                              title="Queue this task"
                              aria-label="Queue this task"
                            >
                              <PlayCircle className="size-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onPin(task.id)}
                            className="p-1 touch:p-[15px] rounded text-muted-foreground hover:text-foreground hover:bg-muted"
                            title={pinned ? "Unpin" : "Pin to top"}
                            aria-label={pinned ? "Unpin" : "Pin to top"}
                          >
                            <Star className={`size-3.5 ${pinned ? "fill-yellow-400 text-yellow-400" : ""}`} />
                          </button>
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            );
          })}
        </table>
      </div>
    </>
  );
}
