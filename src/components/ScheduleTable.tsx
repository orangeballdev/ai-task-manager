"use client";

// The scheduled tasks page's table: one ~40px row per recurring task, in collapsible groups
// (project / how often / none). Below the lg breakpoint each schedule is a compact two-line
// row instead, with no sideways scrolling. Rows arrive filtered, sorted and grouped by
// ScheduledTasksView; the pure logic is in src/lib/schedule-list.ts and src/lib/cron-describe.ts.
import Link from "next/link";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Flame, MoreHorizontal, Pencil, PlayCircle, Trash2 } from "lucide-react";
import { StatusWord } from "@/components/shell/StatusWord";
import { Switch } from "@/components/ui/switch";
import { buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { describeCron } from "@/lib/cron-describe";
import { formatRunUsage, hasReachedRunLimit } from "@/lib/max-runs";
import { stripProjectPrefix } from "@/lib/schedule-projects";
import {
  LAST_RUN_LABEL,
  formatExactTime,
  formatNextRun,
  formatRelative,
  lastRunState,
  selectionState,
  type ScheduleGroup,
  type ScheduleSection,
  type ScheduleSort,
  type ScheduleSortColumn,
} from "@/lib/schedule-list";
import type { ScheduleTemplate } from "@/lib/recurring-schedules-store";
import { EmptyValue } from "@/components/EmptyValue";

export interface ScheduleRowActions {
  onToggle: (id: string, enabled: boolean) => void;
  onRunNow: (id: string) => void;
  onDelete: (id: string) => void;
}

interface TableProps extends ScheduleRowActions {
  sections: ScheduleSection<ScheduleTemplate>[];
  group: ScheduleGroup;
  sort: ScheduleSort;
  onSort: (column: ScheduleSortColumn) => void;
  collapsed: ReadonlySet<string>;
  onToggleSection: (key: string) => void;
  selected: ReadonlySet<string>;
  onSelect: (ids: string[]) => void;
  nextRuns: Map<string, Date | null>;
  timeZone: string;
  now: Date;
}

// ── Cells shared by the table and the phone rows ─────────────────────────────────────────

function displayTitle(t: ScheduleTemplate, group: ScheduleGroup): string {
  return group === "project" ? stripProjectPrefix(t.title, t.project.name) : t.title;
}

function ScheduleText({ t, timeZone }: { t: ScheduleTemplate; timeZone: string }) {
  const d = describeCron(t.cronExpression);
  const tip = d.described ? `${t.cronExpression} (${timeZone})` : `Cron expression, in ${timeZone}`;
  return (
    <span className={`truncate ${d.described ? "" : "font-mono text-xs"}`} title={tip}>
      {d.text}
    </span>
  );
}

function NextRunText({ t, next, timeZone, now }: { t: ScheduleTemplate; next: Date | null; timeZone: string; now: Date }) {
  if (!t.isEnabled) return <span className="text-muted-foreground">Off</span>;
  if (hasReachedRunLimit(t)) {
    return <span className="text-status-needs" title={`Run limit reached (${formatRunUsage(t)}). Edit the task to raise the limit.`}>Limit reached</span>;
  }
  if (!next) return <span className="text-muted-foreground" title="The schedule can't be read"><EmptyValue label="The schedule can't be read" /></span>;
  return (
    <time dateTime={next.toISOString()} title={formatExactTime(next, timeZone)} className="tabular-nums">
      {formatNextRun(next, now)}
    </time>
  );
}

function LastRunText({ t, timeZone, now }: { t: ScheduleTemplate; timeZone: string; now: Date }) {
  const state = lastRunState(t.lastRun?.status);
  const { label, tone } = LAST_RUN_LABEL[state];
  if (!t.lastRun) return <span className="text-muted-foreground">{label}</span>;
  const at = new Date(t.lastRun.createdAt);
  const stats = t.stats && t.stats.total > 0 ? ` · last 30 days: ${t.stats.completed} succeeded, ${t.stats.failed} failed of ${t.stats.total}` : "";
  return (
    <Link
      href={`/tasks/${t.lastRun.id}`}
      className="inline-flex min-w-0 items-center gap-1.5 rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title={`Started ${formatExactTime(at, timeZone)}${stats}`}
      aria-label={`Last run: ${label}, ${formatRelative(at, now)}. Open the run.`}
    >
      <StatusWord label={label} tone={tone} />
      <span className="truncate text-muted-foreground tabular-nums">{formatRelative(at, now)}</span>
    </Link>
  );
}

function RowMenu({ t, onRunNow, onDelete }: { t: ScheduleTemplate } & Pick<ScheduleRowActions, "onRunNow" | "onDelete">) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={`Actions for ${t.title}`} className={buttonVariants({ variant: "ghost", size: "icon-sm" })}>
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        <DropdownMenuItem onClick={() => onRunNow(t.id)}>
          <PlayCircle />
          Run now
        </DropdownMenuItem>
        <DropdownMenuItem render={<Link href={`/tasks/${t.id}/edit`} />}>
          <Pencil />
          Edit
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => onDelete(t.id)}>
          <Trash2 />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Checkbox({ checked, indeterminate, onChange, label }: { checked: boolean; indeterminate?: boolean; onChange: () => void; label: string }) {
  return (
    // The label pads the tap area on touch screens without moving anything.
    <label className="inline-flex cursor-pointer touch:-m-3 touch:p-3">
      <input
        type="checkbox"
        checked={checked}
        ref={(el) => { if (el) el.indeterminate = !!indeterminate; }}
        onChange={onChange}
        aria-label={label}
        className="size-4 cursor-pointer rounded accent-primary"
      />
    </label>
  );
}

function TitleCell({ t, group }: { t: ScheduleTemplate; group: ScheduleGroup }) {
  const title = displayTitle(t, group);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {t.isHailMary && <Flame className="size-3.5 shrink-0 text-orange-500" aria-label="Hail Mary task" />}
      <Link href={`/tasks/${t.id}`} className="truncate font-medium text-foreground hover:underline touch:-my-2 touch:py-2" title={t.title}>
        {title}
      </Link>
      {t.maxRuns != null && !hasReachedRunLimit(t) && (
        <span className="shrink-0 rounded bg-muted px-1.5 text-[11px] text-muted-foreground tabular-nums" title="Scheduled runs used out of the maximum">
          {formatRunUsage(t)}
        </span>
      )}
    </span>
  );
}

// ── Group headers ────────────────────────────────────────────────────────────────────────

function SectionSummary({ section, group, timeZone, now }: { section: ScheduleSection<ScheduleTemplate>; group: ScheduleGroup; timeZone: string; now: Date }) {
  const nextTitle = section.next ? (group === "project" ? stripProjectPrefix(section.next.title, section.label) : section.next.title) : "";
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs font-normal text-muted-foreground">
      <span className="shrink-0 tabular-nums">
        {section.total} schedule{section.total === 1 ? "" : "s"} · {section.on} on
      </span>
      {section.next && (
        <span className="hidden min-w-0 truncate sm:inline" title={`${section.next.title}: ${formatExactTime(section.next.at, timeZone)}`}>
          · next {formatNextRun(section.next.at, now)}
          <span className="hidden lg:inline"> ({nextTitle})</span>
        </span>
      )}
      {section.failed > 0 && <span className="shrink-0"><StatusWord label={`${section.failed} failed`} tone="blocked" /></span>}
      {section.needsApproval > 0 && <span className="shrink-0"><StatusWord label={`${section.needsApproval} need${section.needsApproval === 1 ? "s" : ""} approval`} tone="needs" /></span>}
    </span>
  );
}

function SectionHeader({
  section,
  group,
  collapsed,
  onToggle,
  selected,
  onSelect,
  timeZone,
  now,
}: {
  section: ScheduleSection<ScheduleTemplate>;
  group: ScheduleGroup;
  collapsed: boolean;
  onToggle: () => void;
  selected: ReadonlySet<string>;
  onSelect: (ids: string[]) => void;
  timeZone: string;
  now: Date;
}) {
  const ids = section.items.map((t) => t.id);
  const sel = selectionState(selected, ids);
  return (
    <div className="flex min-h-9 items-center gap-2 px-3 py-1">
      <Checkbox
        checked={sel === "all"}
        indeterminate={sel === "some"}
        onChange={() => onSelect(ids)}
        label={`Select all ${section.total} in ${section.label}`}
      />
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="flex touch:min-h-11 min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {collapsed ? <ChevronRight className="size-4 shrink-0 text-muted-foreground" /> : <ChevronDown className="size-4 shrink-0 text-muted-foreground" />}
        <span className="shrink-0 truncate text-sm font-medium text-foreground max-w-[45%]">{section.label}</span>
        <SectionSummary section={section} group={group} timeZone={timeZone} now={now} />
      </button>
    </div>
  );
}

// ── Table ────────────────────────────────────────────────────────────────────────────────

const COLUMNS: { key: ScheduleSortColumn; label: string; className: string }[] = [
  { key: "name", label: "Name", className: "" },
  { key: "project", label: "Project", className: "w-36 xl:w-44" },
  { key: "schedule", label: "Schedule", className: "w-48 xl:w-60" },
  { key: "next", label: "Next run", className: "w-28 xl:w-32" },
  { key: "last", label: "Last run", className: "w-44 xl:w-52" },
];

export function ScheduleTable(props: TableProps) {
  const { sections, group, sort, onSort, collapsed, onToggleSection, selected, onSelect, nextRuns, timeZone, now } = props;
  const columns = COLUMNS.filter((c) => c.key !== "project" || group !== "project");
  const colSpan = columns.length + 3;
  const showHeaders = group !== "none";

  return (
    <>
      {/* lg and up: the table */}
      <div className="hidden w-full rounded-lg border border-border lg:block">
        <table className="w-full table-fixed border-collapse text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr className="border-b border-border">
              <th scope="col" className="w-9 px-3 py-2"><span className="sr-only">Select</span></th>
              <th scope="col" className="w-14 px-1 py-2 text-left font-medium">On</th>
              {columns.map((c) => {
                const dir = sort.column === c.key ? sort.dir : null;
                return (
                  <th
                    key={c.key}
                    scope="col"
                    aria-sort={dir ? (dir === "asc" ? "ascending" : "descending") : undefined}
                    className={`px-3 py-2 text-left font-medium whitespace-nowrap ${c.className}`}
                  >
                    <button
                      type="button"
                      onClick={() => onSort(c.key)}
                      className={`inline-flex touch:min-h-10 items-center gap-1 rounded transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${dir ? "text-foreground" : ""}`}
                      title={`Sort by ${c.label.toLowerCase()}`}
                    >
                      {c.label}
                      {dir && (dir === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
                    </button>
                  </th>
                );
              })}
              <th scope="col" className="w-12 px-2 py-2"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          {sections.map((section) => {
            const isCollapsed = showHeaders && collapsed.has(section.key);
            return (
              <tbody key={section.key}>
                {showHeaders && (
                  <tr className="border-b border-border bg-muted/20">
                    <td colSpan={colSpan} className="p-0">
                      <SectionHeader
                        section={section}
                        group={group}
                        collapsed={isCollapsed}
                        onToggle={() => onToggleSection(section.key)}
                        selected={selected}
                        onSelect={onSelect}
                        timeZone={timeZone}
                        now={now}
                      />
                    </td>
                  </tr>
                )}
                {!isCollapsed && section.items.map((t) => (
                  <tr
                    key={t.id}
                    className={`h-10 border-b border-border/60 last:border-b-0 hover:bg-muted/30 ${selected.has(t.id) ? "bg-primary/5" : ""} ${t.isEnabled ? "" : "text-muted-foreground"}`}
                  >
                    <td className="px-3 align-middle">
                      <Checkbox checked={selected.has(t.id)} onChange={() => onSelect([t.id])} label={`Select ${t.title}`} />
                    </td>
                    <td className="px-1 align-middle">
                      <Switch
                        checked={t.isEnabled}
                        onCheckedChange={(v) => props.onToggle(t.id, v)}
                        aria-label={t.isEnabled ? `Switch off ${t.title}` : `Switch on ${t.title}`}
                      />
                    </td>
                    {columns.map((c) => (
                      <td key={c.key} className={`max-w-0 px-3 align-middle ${c.className}`}>
                        <span className="flex min-w-0">
                          {c.key === "name" && <TitleCell t={t} group={group} />}
                          {c.key === "project" && <span className="truncate text-muted-foreground" title={t.project.key}>{t.project.name}</span>}
                          {c.key === "schedule" && <ScheduleText t={t} timeZone={timeZone} />}
                          {c.key === "next" && <NextRunText t={t} next={nextRuns.get(t.id) ?? null} timeZone={timeZone} now={now} />}
                          {c.key === "last" && <LastRunText t={t} timeZone={timeZone} now={now} />}
                        </span>
                      </td>
                    ))}
                    <td className="px-2 text-right align-middle">
                      <RowMenu t={t} onRunNow={props.onRunNow} onDelete={props.onDelete} />
                    </td>
                  </tr>
                ))}
              </tbody>
            );
          })}
        </table>
      </div>

      {/* Below lg: compact two-line rows */}
      <div className="flex flex-col overflow-hidden rounded-lg border border-border lg:hidden">
        {sections.map((section) => {
          const isCollapsed = showHeaders && collapsed.has(section.key);
          return (
            <section key={section.key} aria-label={showHeaders ? section.label : undefined} className="border-b border-border last:border-b-0">
              {showHeaders && (
                <div className="border-b border-border bg-muted/20">
                  <SectionHeader
                    section={section}
                    group={group}
                    collapsed={isCollapsed}
                    onToggle={() => onToggleSection(section.key)}
                    selected={selected}
                    onSelect={onSelect}
                    timeZone={timeZone}
                    now={now}
                  />
                </div>
              )}
              {!isCollapsed && (
                <ul>
                  {section.items.map((t) => (
                    <li
                      key={t.id}
                      className={`flex items-start gap-2 border-b border-border/60 px-3 py-2 last:border-b-0 ${selected.has(t.id) ? "bg-primary/5" : ""} ${t.isEnabled ? "" : "text-muted-foreground"}`}
                    >
                      <span className="pt-0.5">
                        <Checkbox checked={selected.has(t.id)} onChange={() => onSelect([t.id])} label={`Select ${t.title}`} />
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <TitleCell t={t} group={group} />
                        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                          <ScheduleText t={t} timeZone={timeZone} />
                          <span aria-hidden="true">·</span>
                          <span className="shrink-0"><NextRunText t={t} next={nextRuns.get(t.id) ?? null} timeZone={timeZone} now={now} /></span>
                          {t.lastRun && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="min-w-0 truncate"><LastRunText t={t} timeZone={timeZone} now={now} /></span>
                            </>
                          )}
                          {group !== "project" && (
                            <span className="hidden min-w-0 truncate min-[420px]:inline">· {t.project.name}</span>
                          )}
                        </div>
                      </div>
                      <Switch
                        checked={t.isEnabled}
                        onCheckedChange={(v) => props.onToggle(t.id, v)}
                        aria-label={t.isEnabled ? `Switch off ${t.title}` : `Switch on ${t.title}`}
                        className="mt-0.5"
                      />
                      <RowMenu t={t} onRunNow={props.onRunNow} onDelete={props.onDelete} />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </>
  );
}
