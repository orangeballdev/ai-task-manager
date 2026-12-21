// The Tasks pages' Board / List / Scheduled tabs (src/lib/tasks-tabs.ts, TasksTabs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { TasksTabs } from "@/components/TasksTabs";
import { taskListFilter, tasksTabs, upcomingTasks } from "../tasks-tabs";
import type { Task } from "../types";

const NOW = new Date("2026-12-21T12:00:00Z");
const t = (id: string, over: Partial<Task>) => ({ id, status: "pending", scheduledFor: null, repos: [], ...over }) as unknown as Task;

test("Board, List and Scheduled; no Board while it's switched off", () => {
  assert.deepEqual(tasksTabs({ boardEnabled: true, scheduledCount: 3 }).map((x) => x.href), ["/tasks/kanban", "/tasks", "/tasks?tab=scheduled"]);
  assert.deepEqual(tasksTabs({ boardEnabled: false, scheduledCount: 0 }).map((x) => x.id), ["list", "scheduled"]);
});

test("the current tab is marked and Scheduled shows its count", () => {
  const html = renderToStaticMarkup(<TasksTabs active="scheduled" boardEnabled scheduledCount={3} />);
  assert.match(html, /<a aria-current="page"[^>]*href="\/tasks\?tab=scheduled"|<a [^>]*href="\/tasks\?tab=scheduled"[^>]*aria-current="page"/);
  assert.equal(html.split('aria-current="page"').length - 1, 1);
  assert.match(html, />3</);
  assert.doesNotMatch(renderToStaticMarkup(<TasksTabs active="list" boardEnabled scheduledCount={0} />), />0</);
});

test("the list filter reads ?tab=, anything else is All", () => {
  assert.equal(taskListFilter("webhook"), "webhook");
  assert.equal(taskListFilter("adhoc"), "adhoc");
  for (const v of [null, undefined, "scheduled", "nope"]) assert.equal(taskListFilter(v), "all");
});

test("upcoming: pending tasks with a future time, soonest first", () => {
  const tasks = [
    t("late", { scheduledFor: "2026-12-24T09:00:00Z" }),
    t("soon", { scheduledFor: "2026-12-23T09:00:00Z" }),
    t("past", { scheduledFor: "2026-12-20T09:00:00Z" }),
    t("ran", { scheduledFor: "2026-12-25T09:00:00Z", status: "completed" }),
    t("none", {}),
  ];
  assert.deepEqual(upcomingTasks(tasks, NOW).map((x) => x.id), ["soon", "late"]);
});
