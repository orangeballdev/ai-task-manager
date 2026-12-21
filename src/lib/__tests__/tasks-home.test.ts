import { test } from "node:test";
import assert from "node:assert/strict";
import { lastTasksViewFromCookie, resolveHomePage, resolveTasksHome } from "../tasks-home";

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

test("the home page is the assistant chat unless another page is picked", () => {
  for (const unset of [undefined, null, "", "/", "/home"]) {
    assert.equal(resolveHomePage(unset), "/chat");
    assert.equal(resolveHomePage(unset, false), "/chat");
  }
  assert.equal(resolveHomePage("/tasks/kanban"), "/tasks/kanban");
  assert.equal(resolveHomePage("/analytics"), "/analytics");
  assert.equal(resolveHomePage("/tasks/kanban", false), "/tasks");
});

test("reads the view from a cookie string", () => {
  assert.equal(lastTasksViewFromCookie("a=1; tasks_view=kanban; b=2"), "kanban");
  assert.equal(lastTasksViewFromCookie("tasks_view=x"), null);
  assert.equal(lastTasksViewFromCookie(""), null);
});
