// The scheduled tasks page (/tasks?tab=scheduled): next runs, last-run outcomes, search and
// filters, sorting, grouping, the 7-day agenda and the URL state. Pure, unit-tested in
// src/lib/__tests__/schedule-list.test.ts. Plain-English schedules: src/lib/cron-describe.ts;
// project names: src/lib/schedule-projects.ts; loading: src/lib/recurring-schedules-store.ts.
import { CronExpressionParser } from "cron-parser";
import { CRON_FREQUENCY_LABELS, describeCron, type CronFrequency } from "./cron-describe";
import { hasReachedRunLimit } from "./max-runs";
import { NO_PROJECT_KEY, type ScheduleProject } from "./schedule-projects";

// ── Items ────────────────────────────────────────────────────────────────────────────────

export interface ScheduleLastRun {
  id: string;
  status: string;
  /** When the run was created (ISO). */
  createdAt: string;
  /** When it last changed (ISO), e.g. when it finished. */
  updatedAt: string;
}

/** The fields of a recurring template the page works with (a subset of Task). */
export interface ScheduleItem {
  id: string;
  title: string;
  isEnabled: boolean;
  isHailMary?: boolean;
  cronExpression: string | null;
  maxRuns?: number | null;
  runCount?: number | null;
  lastScheduledAt: string | Date | null;
  createdAt: string | Date;
  project: ScheduleProject;
  lastRun: ScheduleLastRun | null;
}

const toDate = (v: string | Date) => (v instanceof Date ? v : new Date(v));

// ── Next runs ────────────────────────────────────────────────────────────────────────────

/**
 * When the worker will next start this schedule, worked out exactly as the worker does
 * (`triggerRecurringTasks()`): the first cron slot after the last scheduled run (or creation),
 * in the server's time zone `tz`. A slot already in the past means it is due now (the worker
 * polls every few seconds). Paused schedules, ones that used up their run limit and invalid
 * expressions have no next run.
 */
export function nextRunAt(item: Pick<ScheduleItem, "isEnabled" | "cronExpression" | "maxRuns" | "runCount" | "lastScheduledAt" | "createdAt">, tz?: string): Date | null {
  if (!item.isEnabled || !item.cronExpression || hasReachedRunLimit(item)) return null;
  try {
    return CronExpressionParser.parse(item.cronExpression, {
      currentDate: toDate(item.lastScheduledAt ?? item.createdAt),
      ...(tz ? { tz } : {}),
    }).next().toDate();
  } catch {
    return null;
  }
}

/**
 * The start times of this schedule between `now` and `until`, at most `limit` (and never more
 * than its remaining run limit). An overdue slot counts as starting `now`, and the next slots
 * follow on from then, as the worker would schedule them.
 */
export function upcomingRunTimes(item: ScheduleItem, tz: string | undefined, now: Date, until: Date, limit = 500): Date[] {
  const first = nextRunAt(item, tz);
  if (!first) return [];
  const remaining = item.maxRuns == null ? Infinity : Math.max(0, item.maxRuns - (item.runCount ?? 0));
  const max = Math.min(limit, remaining);
  const out: Date[] = [];
  let at = first < now ? now : first;
  if (at > until || max === 0) return out;
  out.push(at);
  try {
    const it = CronExpressionParser.parse(item.cronExpression!, { currentDate: at, ...(tz ? { tz } : {}) });
    while (out.length < max) {
      at = it.next().toDate();
      if (at > until) break;
      out.push(at);
    }
  } catch { /* keep what we have */ }
  return out;
}

// ── Last run ─────────────────────────────────────────────────────────────────────────────

export type LastRunState = "ok" | "no_changes" | "failed" | "stopped" | "needs" | "running" | "queued" | "none";
export type ScheduleTone = "running" | "needs" | "blocked" | "idle" | "muted";

export function lastRunState(status: string | null | undefined): LastRunState {
  switch (status) {
    case undefined:
    case null:
    case "":
      return "none";
    case "completed": return "ok";
    case "no_changes": return "no_changes";
    case "failed":
    case "timedout":
      return "failed";
    case "killed": return "stopped";
    case "awaiting_approval": return "needs";
    case "running":
    case "installing_tools":
      return "running";
    default:
      return "queued";
  }
}

/** The coloured word for a last-run state (StatusWord tones). */
export const LAST_RUN_LABEL: Record<LastRunState, { label: string; tone: ScheduleTone }> = {
  ok: { label: "Succeeded", tone: "running" },
  no_changes: { label: "No changes", tone: "running" },
  failed: { label: "Failed", tone: "blocked" },
  stopped: { label: "Stopped", tone: "muted" },
  needs: { label: "Needs approval", tone: "needs" },
  running: { label: "Running", tone: "running" },
  queued: { label: "Queued", tone: "idle" },
  none: { label: "Never run", tone: "muted" },
};

/** The latest run failed or is waiting for an approval: something needs the user. */
export function needsAttention(item: Pick<ScheduleItem, "lastRun">): boolean {
  const s = lastRunState(item.lastRun?.status);
  return s === "failed" || s === "needs";
}

// ── URL state: search, filters, grouping, sorting, view ──────────────────────────────────

export type ScheduleStateFilter = "all" | "on" | "off";
export type ScheduleGroup = "project" | "none" | "frequency";
export type ScheduleView = "table" | "agenda";
export const SCHEDULE_SORT_COLUMNS = ["name", "project", "schedule", "next", "last"] as const;
export type ScheduleSortColumn = (typeof SCHEDULE_SORT_COLUMNS)[number];
export interface ScheduleSort { column: ScheduleSortColumn; dir: "asc" | "desc" }

export interface ScheduleFilters {
  q: string;
  /** A project key (ScheduleProject.key), or null for every project. */
  project: string | null;
  state: ScheduleStateFilter;
  attention: boolean;
}

export interface ScheduleUrlState {
  filters: ScheduleFilters;
  group: ScheduleGroup;
  sort: ScheduleSort;
  view: ScheduleView;
}

export const DEFAULT_SCHEDULE_SORT: ScheduleSort = { column: "next", dir: "asc" };
export const EMPTY_SCHEDULE_FILTERS: ScheduleFilters = { q: "", project: null, state: "all", attention: false };

export const SCHEDULE_GROUP_LABELS: Record<ScheduleGroup, string> = {
  project: "Project",
  frequency: "How often",
  none: "None",
};

type ParamsLike = URLSearchParams | { get(name: string): string | null };

export function parseScheduleSort(raw: string | null | undefined): ScheduleSort {
  if (!raw) return DEFAULT_SCHEDULE_SORT;
  const dir = raw.startsWith("-") ? "desc" : "asc";
  const column = raw.replace(/^-/, "") as ScheduleSortColumn;
  return SCHEDULE_SORT_COLUMNS.includes(column) ? { column, dir } : DEFAULT_SCHEDULE_SORT;
}

export function serializeScheduleSort(sort: ScheduleSort): string {
  return `${sort.dir === "desc" ? "-" : ""}${sort.column}`;
}

/** Clicking a column header: ascending first, then descending, then ascending again. */
export function nextScheduleSort(current: ScheduleSort, column: ScheduleSortColumn): ScheduleSort {
  if (current.column !== column) return { column, dir: "asc" };
  return { column, dir: current.dir === "asc" ? "desc" : "asc" };
}

export function parseScheduleUrlState(params: ParamsLike): ScheduleUrlState {
  const state = params.get("state");
  const group = params.get("group");
  return {
    filters: {
      q: (params.get("q") ?? "").slice(0, 200),
      project: params.get("project") || null,
      state: state === "on" || state === "off" ? state : "all",
      attention: params.get("attention") === "1",
    },
    group: group === "none" || group === "frequency" ? group : "project",
    sort: parseScheduleSort(params.get("sort")),
    view: params.get("view") === "agenda" ? "agenda" : "table",
  };
}

const SCHEDULE_PARAM_KEYS = ["q", "project", "state", "attention", "group", "sort", "view"];

/**
 * The query string for a state, keeping unrelated params (such as `tab=scheduled`) and leaving
 * defaults out so plain links stay plain.
 */
export function serializeScheduleUrlState(state: ScheduleUrlState, base: ParamsLike & { toString(): string }): string {
  const out = new URLSearchParams(base.toString());
  for (const k of SCHEDULE_PARAM_KEYS) out.delete(k);
  const { filters, group, sort, view } = state;
  if (filters.q.trim()) out.set("q", filters.q);
  if (filters.project) out.set("project", filters.project);
  if (filters.state !== "all") out.set("state", filters.state);
  if (filters.attention) out.set("attention", "1");
  if (group !== "project") out.set("group", group);
  if (sort.column !== DEFAULT_SCHEDULE_SORT.column || sort.dir !== DEFAULT_SCHEDULE_SORT.dir) out.set("sort", serializeScheduleSort(sort));
  if (view !== "table") out.set("view", view);
  return out.toString();
}

export function hasActiveFilters(filters: ScheduleFilters): boolean {
  return !!filters.q.trim() || !!filters.project || filters.state !== "all" || filters.attention;
}

/** Search (every word must appear in the name or project) plus the project, on/off and attention filters. */
export function filterSchedules<T extends ScheduleItem>(items: T[], filters: ScheduleFilters): T[] {
  const words = filters.q.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((t) => {
    if (filters.project && t.project.key !== filters.project) return false;
    if (filters.state === "on" && !t.isEnabled) return false;
    if (filters.state === "off" && t.isEnabled) return false;
    if (filters.attention && !needsAttention(t)) return false;
    if (words.length) {
      const hay = `${t.title} ${t.project.name}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

/** The projects present, by name ("No project" last), with how many schedules each has. */
export function scheduleProjects(items: ScheduleItem[]): { key: string; name: string; count: number }[] {
  const map = new Map<string, { key: string; name: string; count: number }>();
  for (const t of items) {
    const p = map.get(t.project.key) ?? { key: t.project.key, name: t.project.name, count: 0 };
    p.count += 1;
    map.set(t.project.key, p);
  }
  return [...map.values()].sort(compareProjects);
}

function compareProjects(a: { key: string; name: string }, b: { key: string; name: string }): number {
  if (a.key === NO_PROJECT_KEY) return b.key === NO_PROJECT_KEY ? 0 : 1;
  if (b.key === NO_PROJECT_KEY) return -1;
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.key.localeCompare(b.key);
}

export type NextRunOf = (item: ScheduleItem) => Date | null;

/**
 * Sort by a column. Rows with no value (no next run, never run) always go last, whichever the
 * direction; ties fall back to the name so the order is stable.
 */
export function sortSchedules<T extends ScheduleItem>(items: T[], sort: ScheduleSort, nextOf: NextRunOf): T[] {
  const byName = (a: T, b: T) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id);
  const value = (t: T): number | string | null => {
    switch (sort.column) {
      case "name": return t.title.toLowerCase();
      case "project": return t.project.key === NO_PROJECT_KEY ? null : t.project.name.toLowerCase();
      case "schedule": return t.cronExpression ? describeCron(t.cronExpression).sortKey : null;
      case "next": return nextOf(t)?.getTime() ?? null;
      case "last": return t.lastRun ? new Date(t.lastRun.createdAt).getTime() : null;
    }
  };
  const sign = sort.dir === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va === null || vb === null) return va === vb ? byName(a, b) : va === null ? 1 : -1;
    const cmp = typeof va === "number" && typeof vb === "number" ? va - vb : String(va).localeCompare(String(vb));
    return cmp !== 0 ? cmp * sign : byName(a, b);
  });
}

// ── Grouping ─────────────────────────────────────────────────────────────────────────────

export interface ScheduleSection<T extends ScheduleItem> {
  key: string;
  label: string;
  items: T[];
  total: number;
  on: number;
  /** The soonest next run in the section, and which schedule it is. */
  next: { at: Date; title: string } | null;
  failed: number;
  needsApproval: number;
}

const FREQUENCY_ORDER: CronFrequency[] = ["daily", "weekly", "monthly", "other"];

function summarise<T extends ScheduleItem>(key: string, label: string, items: T[], nextOf: NextRunOf): ScheduleSection<T> {
  let next: ScheduleSection<T>["next"] = null;
  let failed = 0;
  let needsApproval = 0;
  for (const t of items) {
    const at = nextOf(t);
    if (at && (!next || at < next.at)) next = { at, title: t.title };
    const s = lastRunState(t.lastRun?.status);
    if (s === "failed") failed += 1;
    if (s === "needs") needsApproval += 1;
  }
  return { key, label, items, total: items.length, on: items.filter((t) => t.isEnabled).length, next, failed, needsApproval };
}

/** Split (already sorted) rows into sections; the order inside each section is kept. */
export function groupSchedules<T extends ScheduleItem>(items: T[], group: ScheduleGroup, nextOf: NextRunOf): ScheduleSection<T>[] {
  if (group === "none") return [summarise("all", "All schedules", items, nextOf)];
  if (group === "frequency") {
    const buckets = new Map<CronFrequency, T[]>();
    for (const t of items) {
      const f = describeCron(t.cronExpression).frequency;
      buckets.set(f, [...(buckets.get(f) ?? []), t]);
    }
    return FREQUENCY_ORDER.filter((f) => buckets.has(f)).map((f) => summarise(`frequency:${f}`, CRON_FREQUENCY_LABELS[f], buckets.get(f)!, nextOf));
  }
  const buckets = new Map<string, { project: ScheduleProject; items: T[] }>();
  for (const t of items) {
    const b = buckets.get(t.project.key) ?? { project: t.project, items: [] };
    b.items.push(t);
    buckets.set(t.project.key, b);
  }
  return [...buckets.values()]
    .sort((a, b) => compareProjects(a.project, b.project))
    .map((b) => summarise(`project:${b.project.key}`, b.project.name, b.items, nextOf));
}

// ── Selection ────────────────────────────────────────────────────────────────────────────

export function selectionState(selected: ReadonlySet<string>, ids: string[]): "all" | "some" | "none" {
  const n = ids.filter((id) => selected.has(id)).length;
  return n === 0 ? "none" : n === ids.length ? "all" : "some";
}

/** Select every id in `ids`, or clear them all when they are already all selected. Other ids are kept. */
export function toggleSelection(selected: ReadonlySet<string>, ids: string[]): Set<string> {
  const next = new Set(selected);
  if (ids.length > 0 && selectionState(selected, ids) === "all") for (const id of ids) next.delete(id);
  else for (const id of ids) next.add(id);
  return next;
}

/** Only the selected ids the filters still show: bulk actions never touch hidden rows. */
export function visibleSelection(selected: ReadonlySet<string>, visibleIds: string[]): string[] {
  return visibleIds.filter((id) => selected.has(id));
}

// ── Times ────────────────────────────────────────────────────────────────────────────────

/** The calendar day (YYYY-MM-DD) of `at` in time zone `tz`. */
export function dayKey(at: Date, tz?: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** "08:30" in time zone `tz`. */
export function formatTimeOfDay(at: Date, tz?: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
}

/** "Tue 22 Dec 2026, 08:30 (Europe/London)": the exact time, with the zone it is in. */
export function formatExactTime(at: Date, tz?: string): string {
  const date = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(at);
  return `${date.replace(/,/g, "")}, ${formatTimeOfDay(at, tz)}${tz ? ` (${tz})` : ""}`;
}

/** "in 5 min", "in 3 h", "in 2 days", "5 min ago", "due now". */
export function formatRelative(at: Date, now: Date): string {
  const diff = at.getTime() - now.getTime();
  const abs = Math.abs(diff);
  const min = Math.round(abs / 60_000);
  if (min < 1) return diff >= 0 ? "due now" : "just now";
  let text: string;
  if (min < 60) text = `${min} min`;
  else if (min < 24 * 60) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    text = h < 6 && m >= 5 ? `${h} h ${m} min` : `${Math.round(min / 60)} h`;
  } else {
    const days = Math.round(min / (24 * 60));
    text = `${days} day${days === 1 ? "" : "s"}`;
  }
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}

/**
 * A next run, relative: a slot already past is "due now" (the worker starts it on its next
 * poll), never "… ago".
 */
export function formatNextRun(at: Date, now: Date): string {
  return at.getTime() <= now.getTime() ? "due now" : formatRelative(at, now);
}

// ── Agenda ───────────────────────────────────────────────────────────────────────────────

export interface AgendaEntry<T extends ScheduleItem> {
  item: T;
  /** The schedule's first run that day. */
  at: Date;
  /** How many times it runs that day (at most AGENDA_DAY_CAP). */
  count: number;
  /** True when it runs more often than AGENDA_DAY_CAP times that day. */
  capped: boolean;
}

export interface AgendaDay<T extends ScheduleItem> {
  key: string;
  label: string;
  entries: AgendaEntry<T>[];
}

export const AGENDA_DAY_CAP = 24;

/** First instant of the day after `at`'s day in `tz` (minute precision), searched forwards then bisected. */
function startOfNextDay(at: Date, tz?: string): Date {
  const key = dayKey(at, tz);
  let lo = at.getTime();
  let hi = lo + 3_600_000;
  while (dayKey(new Date(hi), tz) === key) {
    lo = hi;
    hi += 3_600_000;
  }
  while (hi - lo > 60_000) {
    const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000;
    if (mid <= lo || mid >= hi) break;
    if (dayKey(new Date(mid), tz) === key) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}

/** One entry per day for `item`, skipping ahead to the next day once a day reaches AGENDA_DAY_CAP. */
function agendaEntries<T extends ScheduleItem>(item: T, tz: string | undefined, now: Date, until: Date, keys: Set<string>): AgendaEntry<T>[] {
  const first = nextRunAt(item, tz);
  if (!first) return [];
  let remaining = item.maxRuns == null ? Infinity : Math.max(0, item.maxRuns - (item.runCount ?? 0));
  const out: AgendaEntry<T>[] = [];
  let at: Date | null = first < now ? now : first;
  let guard = 0;
  const iterFrom = (d: Date) => CronExpressionParser.parse(item.cronExpression!, { currentDate: d, ...(tz ? { tz } : {}) });
  try {
    let it = iterFrom(at);
    while (at && at <= until && remaining > 0 && guard++ < 2_000) {
      const key = dayKey(at, tz);
      const last = out[out.length - 1];
      if (last && dayKey(last.at, tz) === key) {
        if (last.count < AGENDA_DAY_CAP) last.count += 1;
        else if (item.maxRuns == null) {
          // Busy schedule: note it runs more often, then jump to the next day.
          last.capped = true;
          it = iterFrom(new Date(startOfNextDay(at, tz).getTime() - 1_000));
          at = it.next().toDate();
          continue;
        } else last.capped = true;
      } else if (keys.has(key)) {
        out.push({ item, at, count: 1, capped: false });
      }
      remaining -= 1;
      at = it.next().toDate();
    }
  } catch { /* keep what we have */ }
  return out.filter((e) => keys.has(dayKey(e.at, tz)));
}

function dayLabel(at: Date, index: number, tz?: string): string {
  if (index === 0) return "Today";
  if (index === 1) return "Tomorrow";
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "short" }).format(at);
}

/**
 * The runs coming up over the next `days` calendar days (today first) in the server's time zone,
 * one entry per schedule per day, soonest first. Paused and used-up schedules are left out.
 */
export function buildAgenda<T extends ScheduleItem>(items: T[], tz: string | undefined, now: Date, days = 7): AgendaDay<T>[] {
  // Day keys from today, robust to DST (step half a day and de-duplicate).
  const dayList: { key: string; at: Date }[] = [];
  for (let i = 0; dayList.length < days && i < days * 3; i++) {
    const at = new Date(now.getTime() + i * 12 * 3_600_000);
    const key = dayKey(at, tz);
    if (!dayList.some((d) => d.key === key)) dayList.push({ key, at });
  }
  const keys = new Set(dayList.map((d) => d.key));
  const until = new Date(now.getTime() + (days + 1) * 24 * 3_600_000);
  const byDay = new Map<string, AgendaEntry<T>[]>(dayList.map((d) => [d.key, []]));

  for (const item of items) {
    for (const entry of agendaEntries(item, tz, now, until, keys)) byDay.get(dayKey(entry.at, tz))!.push(entry);
  }

  return dayList.map((d, i) => ({
    key: d.key,
    label: dayLabel(d.at, i, tz),
    entries: byDay.get(d.key)!.sort((a, b) => a.at.getTime() - b.at.getTime() || a.item.title.localeCompare(b.item.title)),
  }));
}
