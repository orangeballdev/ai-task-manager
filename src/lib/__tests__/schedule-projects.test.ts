// Which project a recurring task is grouped under on the scheduled tasks page.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NO_PROJECT_KEY, projectForTask, stripProjectPrefix } from "../schedule-projects";

const saved = [{ url: "git@github.com:acme/web.git", alias: "Acme website" }];

describe("projectForTask", () => {
  it("uses the first repository, named after the saved repository", () => {
    const p = projectForTask({ repos: [{ url: "https://github.com/acme/web", alias: "web" }, { url: "https://github.com/acme/api", alias: "api" }] }, saved);
    assert.deepEqual(p, { key: "github.com/acme/web", name: "Acme website" });
  });

  it("falls back to the task's own alias for unsaved repositories", () => {
    const p = projectForTask({ repos: [{ url: "https://github.com/acme/api.git", alias: "api" }] }, saved);
    assert.deepEqual(p, { key: "github.com/acme/api", name: "api" });
    assert.equal(projectForTask({ repos: [{ url: "https://github.com/acme/blog.git", alias: " " }] }, []).name, "blog");
  });

  it("uses the owning agent's first repository when the task has none", () => {
    const agents = new Map([["a1", [{ url: "https://github.com/acme/web", alias: "w" }]]]);
    assert.equal(projectForTask({ repos: [], agentId: "a1" }, saved, agents).name, "Acme website");
    assert.equal(projectForTask({ repos: [], agentId: "a1" }, saved, { a1: [{ url: "https://x.org/o/r", alias: "r" }] }).name, "r");
  });

  it("is 'No project' without any repository", () => {
    assert.deepEqual(projectForTask({ repos: [] }, saved), { key: NO_PROJECT_KEY, name: "No project" });
    assert.equal(projectForTask({ repos: [], agentId: "missing" }, saved, new Map()).key, NO_PROJECT_KEY);
  });
});

describe("stripProjectPrefix", () => {
  it("drops a leading project name that repeats the header", () => {
    assert.equal(stripProjectPrefix("ai-task-manager: Daily health check", "ai-task-manager"), "Daily health check");
    assert.equal(stripProjectPrefix("AI Task Manager – blog batch", "ai-task-manager"), "blog batch");
    assert.equal(stripProjectPrefix("whosfreewhen monthly check", "whosfreewhen"), "monthly check");
    assert.equal(stripProjectPrefix("[web] nightly", "web"), "[web] nightly");
  });

  it("keeps the title when the match isn't a whole word or nothing would be left", () => {
    assert.equal(stripProjectPrefix("apiary checks", "api"), "apiary checks");
    assert.equal(stripProjectPrefix("web", "web"), "web");
    assert.equal(stripProjectPrefix("web —", "web"), "web —");
    assert.equal(stripProjectPrefix("No project: x", "No project"), "No project: x");
  });
});
