// The scheduled tasks page: next runs (as the worker computes them), last-run outcomes,
// filters, sorting, grouping, selection, the URL state and the 7-day agenda.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAgenda,
  dayKey,
  filterSchedules,
  formatExactTime,
  formatNextRun,
  formatRelative,
  groupSchedules,
  lastRunState,
  needsAttention,
  nextRunAt,
  nextScheduleSort,
  parseScheduleUrlState,
  scheduleProjects,
  selectionState,
  serializeScheduleUrlState,
  sortSchedules,
  toggleSelection,
  upcomingRunTimes,
  visibleSelection,
  EMPTY_SCHEDULE_FILTERS,
  type ScheduleItem,
} from "../schedule-list";

const UTC = "UTC";
const NOW = new Date("2026-12-22T12:00:00Z"); // a Tuesday

function item(over: Partial<ScheduleItem> & { id: string }): ScheduleItem {
  return {
    title: over.id,
    isEnabled: true,
    cronExpression: "30 8 * * *",
    maxRuns: null,
    runCount: 0,
    lastScheduledAt: "2026-12-22T08:30:00Z",
    createdAt: "2026-01-01T00:00:00Z",
    project: { key: "github.com/acme/web", name: "web" },
    lastRun: null,
    ...over,
  };
}

const run = (status: string, createdAt = "2026-12-22T08:30:00Z") => ({ id: `r-${status}`, status, createdAt, updatedAt: createdAt });

describe("nextRunAt", () => {
  it("is the first slot after the last scheduled run, in the server's zone", () => {
    assert.equal(nextRunAt(item({ id: "a" }), UTC)?.toISOString(), "2026-12-23T08:30:00.000Z");
    // 08:30 in New York is 13:30 UTC.
    assert.equal(nextRunAt(item({ id: "a" }), "America/New_York")?.toISOString(), "2026-12-22T13:30:00.000Z");
  });

  it("counts from creation when it has never run, and may already be due", () => {
    const due = nextRunAt(item({ id: "a", lastScheduledAt: null, createdAt: "2026-12-20T00:00:00Z" }), UTC);
    assert.equal(due?.toISOString(), "2026-12-20T08:30:00.000Z");
    assert.ok(due! < NOW);
  });

  it("is null when paused, out of runs or invalid", () => {
    assert.equal(nextRunAt(item({ id: "a", isEnabled: false }), UTC), null);
    assert.equal(nextRunAt(item({ id: "a", maxRuns: 3, runCount: 3 }), UTC), null);
    assert.equal(nextRunAt(item({ id: "a", cronExpression: "nope" }), UTC), null);
    assert.equal(nextRunAt(item({ id: "a", cronExpression: null }), UTC), null);
  });
});

describe("upcomingRunTimes", () => {
  it("lists slots up to the window and the remaining run limit", () => {
    const until = new Date("2026-12-26T00:00:00Z");
    assert.equal(upcomingRunTimes(item({ id: "a" }), UTC, NOW, until).length, 3);
    assert.equal(upcomingRunTimes(item({ id: "a", maxRuns: 5, runCount: 4 }), UTC, NOW, until).length, 1);
  });

  it("treats an overdue slot as starting now", () => {
    const times = upcomingRunTimes(item({ id: "a", lastScheduledAt: "2026-12-20T09:00:00Z" }), UTC, NOW, new Date("2026-12-24T00:00:00Z"));
    assert.equal(times[0].getTime(), NOW.getTime());
    assert.equal(times[1].toISOString(), "2026-12-23T08:30:00.000Z");
  });
});

describe("last run", () => {
  it("maps statuses to outcomes", () => {
    assert.equal(lastRunState("completed"), "ok");
    assert.equal(lastRunState("timedout"), "failed");
    assert.equal(lastRunState("killed"), "stopped");
    assert.equal(lastRunState("awaiting_approval"), "needs");
    assert.equal(lastRunState("pending"), "queued");
    assert.equal(lastRunState(null), "none");
  });

  it("needs attention after a failure or while waiting for approval", () => {
    assert.equal(needsAttention(item({ id: "a", lastRun: run("failed") })), true);
    assert.equal(needsAttention(item({ id: "a", lastRun: run("awaiting_approval") })), true);
    assert.equal(needsAttention(item({ id: "a", lastRun: run("completed") })), false);
    assert.equal(needsAttention(item({ id: "a" })), false);
  });
});

const items = [
  item({ id: "h", title: "Health check", lastRun: run("failed") }),
  item({ id: "b", title: "Blog batch", cronExpression: "0 10 * * 4", project: { key: "github.com/acme/blog", name: "blog" } }),
  item({ id: "m", title: "Monthly check", cronExpression: "0 6 1 * *", isEnabled: false, project: { key: "none", name: "No project" } }),
  item({ id: "w", title: "Web deploy", cronExpression: "0 9 * * *", lastScheduledAt: "2026-12-22T09:00:00Z", lastRun: run("awaiting_approval", "2026-12-21T09:00:00Z") }),
];
const nextOf = (t: ScheduleItem) => nextRunAt(t, UTC);

describe("filterSchedules", () => {
  it("searches names and projects, every word must match", () => {
    assert.deepEqual(filterSchedules(items, { ...EMPTY_SCHEDULE_FILTERS, q: "check" }).map((t) => t.id), ["h", "m"]);
    assert.deepEqual(filterSchedules(items, { ...EMPTY_SCHEDULE_FILTERS, q: "web DEPLOY" }).map((t) => t.id), ["w"]);
    assert.deepEqual(filterSchedules(items, { ...EMPTY_SCHEDULE_FILTERS, q: "blog" }).map((t) => t.id), ["b"]);
  });

  it("filters by project, on/off and attention", () => {
    assert.deepEqual(filterSchedules(items, { ...EMPTY_SCHEDULE_FILTERS, project: "github.com/acme/web" }).map((t) => t.id), ["h", "w"]);
    assert.deepEqual(filterSchedules(items, { ...EMPTY_SCHEDULE_FILTERS, state: "off" }).map((t) => t.id), ["m"]);
    assert.deepEqual(filterSchedules(items, { ...EMPTY_SCHEDULE_FILTERS, state: "on" }).map((t) => t.id), ["h", "b", "w"]);
    assert.deepEqual(filterSchedules(items, { ...EMPTY_SCHEDULE_FILTERS, attention: true }).map((t) => t.id), ["h", "w"]);
  });

  it("lists the projects by name with No project last", () => {
    assert.deepEqual(scheduleProjects(items).map((p) => `${p.name}:${p.count}`), ["blog:1", "web:2", "No project:1"]);
  });
});

describe("sortSchedules", () => {
  it("sorts by next run with paused rows last in either direction", () => {
    const asc = { column: "next", dir: "asc" } as const;
    assert.deepEqual(sortSchedules(items, asc, nextOf).map((t) => t.id), ["h", "w", "b", "m"]);
    assert.deepEqual(sortSchedules(items, { ...asc, dir: "desc" }, nextOf).map((t) => t.id), ["b", "w", "h", "m"]);
  });

  it("sorts by name, schedule and last run", () => {
    assert.deepEqual(sortSchedules(items, { column: "name", dir: "asc" }, nextOf).map((t) => t.id), ["b", "h", "m", "w"]);
    assert.deepEqual(sortSchedules(items, { column: "schedule", dir: "asc" }, nextOf).map((t) => t.id), ["h", "w", "b", "m"]);
    assert.deepEqual(sortSchedules(items, { column: "last", dir: "desc" }, nextOf).map((t) => t.id), ["h", "w", "b", "m"]);
  });

  it("cycles a header between ascending and descending", () => {
    const s = nextScheduleSort({ column: "next", dir: "asc" }, "name");
    assert.deepEqual(s, { column: "name", dir: "asc" });
    assert.deepEqual(nextScheduleSort(s, "name"), { column: "name", dir: "desc" });
  });
});

describe("groupSchedules", () => {
  it("groups by project with counts, the next run and warnings", () => {
    const sections = groupSchedules(sortSchedules(items, { column: "next", dir: "asc" }, nextOf), "project", nextOf);
    assert.deepEqual(sections.map((s) => s.label), ["blog", "web", "No project"]);
    const web = sections[1];
    assert.equal(web.total, 2);
    assert.equal(web.on, 2);
    assert.equal(web.failed, 1);
    assert.equal(web.needsApproval, 1);
    assert.equal(web.next?.title, "Health check");
    assert.equal(sections[2].next, null);
    assert.equal(sections[2].on, 0);
  });

  it("groups by frequency or not at all", () => {
    assert.deepEqual(groupSchedules(items, "frequency", nextOf).map((s) => s.label), ["Daily or more often", "Weekly", "Monthly"]);
    const all = groupSchedules(items, "none", nextOf);
    assert.equal(all.length, 1);
    assert.equal(all[0].total, 4);
  });
});

describe("selection", () => {
  it("selects a group, clears it and reports partial selection", () => {
    let sel = toggleSelection(new Set(["x"]), ["a", "b"]);
    assert.deepEqual([...sel].sort(), ["a", "b", "x"]);
    assert.equal(selectionState(sel, ["a", "b"]), "all");
    sel = toggleSelection(sel, ["a", "b"]);
    assert.deepEqual([...sel], ["x"]);
    assert.equal(selectionState(new Set(["a"]), ["a", "b"]), "some");
    assert.equal(selectionState(new Set(), ["a"]), "none");
  });

  it("acts only on rows the filters show", () => {
    assert.deepEqual(visibleSelection(new Set(["a", "hidden"]), ["a", "b"]), ["a"]);
  });
});

describe("URL state", () => {
  it("round-trips and leaves defaults out", () => {
    const base = new URLSearchParams("tab=scheduled");
    const state = parseScheduleUrlState(base);
    assert.equal(serializeScheduleUrlState(state, base), "tab=scheduled");
    const custom = { ...state, filters: { q: "health", project: "github.com/acme/web", state: "off" as const, attention: true }, group: "frequency" as const, sort: { column: "name" as const, dir: "desc" as const }, view: "agenda" as const };
    const qs = serializeScheduleUrlState(custom, base);
    assert.deepEqual(parseScheduleUrlState(new URLSearchParams(qs)), custom);
    assert.ok(qs.startsWith("tab=scheduled&"));
  });

  it("ignores unknown values", () => {
    const s = parseScheduleUrlState(new URLSearchParams("state=maybe&group=x&sort=-nope&view=grid"));
    assert.equal(s.filters.state, "all");
    assert.equal(s.group, "project");
    assert.deepEqual(s.sort, { column: "next", dir: "asc" });
    assert.equal(s.view, "table");
  });
});

describe("times", () => {
  it("formats relative and exact times", () => {
    assert.equal(formatRelative(new Date(NOW.getTime() + 20_000), NOW), "due now");
    assert.equal(formatRelative(new Date(NOW.getTime() + 5 * 60_000), NOW), "in 5 min");
    assert.equal(formatRelative(new Date(NOW.getTime() + 150 * 60_000), NOW), "in 2 h 30 min");
    assert.equal(formatRelative(new Date(NOW.getTime() + 20 * 3_600_000), NOW), "in 20 h");
    assert.equal(formatRelative(new Date(NOW.getTime() - 2 * 86_400_000), NOW), "2 days ago");
    assert.equal(formatExactTime(new Date("2026-12-22T08:30:00Z"), UTC), "Tue 22 Dec 2026, 08:30 (UTC)");
    assert.equal(formatNextRun(new Date(NOW.getTime() - 3_600_000), NOW), "due now");
    assert.equal(formatNextRun(new Date(NOW.getTime() + 5 * 60_000), NOW), "in 5 min");
    assert.equal(dayKey(new Date("2026-12-22T23:30:00Z"), "Asia/Tokyo"), "2026-12-23");
  });
});

describe("buildAgenda", () => {
  it("lists the next 7 days by day, one entry per schedule per day", () => {
    const days = buildAgenda(items, UTC, NOW);
    assert.equal(days.length, 7);
    assert.deepEqual(days.map((d) => d.key), ["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"]);
    assert.equal(days[0].label, "Today");
    assert.equal(days[1].label, "Tomorrow");
    assert.equal(days[2].label, "Thursday 24 Dec");
    // Today: nothing left (08:30 and 09:00 have passed); paused "Monthly check" never appears.
    assert.deepEqual(days[0].entries.map((e) => e.item.id), []);
    assert.deepEqual(days[1].entries.map((e) => e.item.id), ["h", "w"]);
    assert.deepEqual(days[2].entries.map((e) => e.item.id), ["h", "w", "b"]);
    assert.ok(days.every((d) => d.entries.every((e) => e.item.id !== "m")));
  });

  it("counts busy schedules per day and caps the count on every day", () => {
    const days = buildAgenda([item({ id: "q", cronExpression: "*/15 * * * *", lastScheduledAt: NOW.toISOString() })], UTC, NOW);
    assert.equal(days[0].entries[0].count, 24);
    assert.equal(days[0].entries[0].capped, true);
    assert.equal(days[6].entries[0].count, 24);
    assert.equal(days[6].entries[0].at.toISOString(), "2026-12-28T00:00:00.000Z");
    const hourly = buildAgenda([item({ id: "hr", cronExpression: "0 */6 * * *", lastScheduledAt: NOW.toISOString() })], UTC, NOW);
    assert.equal(hourly[0].entries[0].count, 1); // 18:00 only
    assert.equal(hourly[1].entries[0].count, 4);
    assert.equal(hourly[1].entries[0].capped, false);
  });

  it("stops at the run limit", () => {
    const days = buildAgenda([item({ id: "l", maxRuns: 2, runCount: 0 })], UTC, NOW);
    assert.equal(days.flatMap((d) => d.entries).length, 2);
  });
});
