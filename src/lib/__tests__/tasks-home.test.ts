import { test } from "node:test";
import assert from "node:assert/strict";
import { lastTasksViewFromCookie, resolveTasksHome } from "../tasks-home";

test("an explicit from wins", () => {
  assert.equal(resolveTasksHome({ from: "kanban", lastView: "list" }), "/tasks/kanban");
  assert.equal(resolveTasksHome({ from: "list", lastView: "kanban" }), "/tasks");
});

test("falls back to the last tasks view, then a tasks home page, then /tasks", () => {
  assert.equal(resolveTasksHome({ lastView: "kanban" }), "/tasks/kanban");
  assert.equal(resolveTasksHome({ homePage: "/tasks/kanban" }), "/tasks/kanban");
  assert.equal(resolveTasksHome({ homePage: "/tasks/new" }), "/tasks");
  assert.equal(resolveTasksHome({ from: "bogus", lastView: "nope" }), "/tasks");
});

test("the board is skipped while it's disabled", () => {
  assert.equal(resolveTasksHome({ lastView: "kanban", boardEnabled: false }), "/tasks");
  assert.equal(resolveTasksHome({ from: "kanban", boardEnabled: false, homePage: "/tasks" }), "/tasks");
});

test("reads the view from a cookie string", () => {
  assert.equal(lastTasksViewFromCookie("a=1; tasks_view=kanban; b=2"), "kanban");
  assert.equal(lastTasksViewFromCookie("tasks_view=x"), null);
  assert.equal(lastTasksViewFromCookie(""), null);
});
