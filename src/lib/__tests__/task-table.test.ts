/**
 * Unit tests for the /tasks table layout's pure logic (src/lib/task-table.ts).
 *
 *   npx tsx --test src/lib/__tests__/task-table.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TABLE_COLUMNS,
  groupTableTasks,
  parseTableGroup,
  nextTableSort,
  parseTableColumns,
  parseTableSort,
  serializeTableSort,
  sortTableTasks,
  taskKey,
  taskLabels,
  toggleTableColumn,
  type TableTask,
} from "../task-table";

function task(over: Partial<TableTask> & { id: string }): TableTask {
  return {
    title: over.id,
    status: "pending",
    priority: "normal",
    isEnabled: true,
    labels: null,
    estimatedCost: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    repos: [],
    ...over,
  };
}

describe("parseTableColumns", () => {
  it("falls back to the defaults when unset or invalid", () => {
    assert.deepEqual(parseTableColumns(null), DEFAULT_TABLE_COLUMNS);
    assert.deepEqual(parseTableColumns("not json"), DEFAULT_TABLE_COLUMNS);
    assert.deepEqual(parseTableColumns("{}"), DEFAULT_TABLE_COLUMNS);
  });

  it("keeps known columns in canonical order and always includes the title", () => {
    assert.deepEqual(parseTableColumns(JSON.stringify(["updated", "bogus", "repo"])), ["title", "repo", "updated"]);
  });
});

describe("toggleTableColumn", () => {
  it("adds and removes columns, but never the title", () => {
    assert.deepEqual(toggleTableColumn(["title", "repo"], "key"), ["key", "title", "repo"]);
    assert.deepEqual(toggleTableColumn(["title", "repo"], "repo"), ["title"]);
    assert.deepEqual(toggleTableColumn(["title"], "title"), ["title"]);
  });
});

describe("table sort state", () => {
  it("round-trips and rejects junk", () => {
    assert.deepEqual(parseTableSort(serializeTableSort({ column: "repo", dir: "desc" })), { column: "repo", dir: "desc" });
    assert.equal(parseTableSort("sideways:repo"), null);
    assert.equal(parseTableSort("asc:nope"), null);
    assert.equal(serializeTableSort(null), null);
  });

  it("cycles first direction → other direction → unsorted", () => {
    let s = nextTableSort(null, "title");
    assert.deepEqual(s, { column: "title", dir: "asc" });
    s = nextTableSort(s, "title");
    assert.deepEqual(s, { column: "title", dir: "desc" });
    assert.equal(nextTableSort(s, "title"), null);
    // Dates start newest-first; a different column starts over.
    assert.deepEqual(nextTableSort({ column: "title", dir: "asc" }, "updated"), { column: "updated", dir: "desc" });
  });
});

describe("sortTableTasks", () => {
  it("keeps the incoming order with no sort", () => {
    const list = [task({ id: "b" }), task({ id: "a" })];
    assert.equal(sortTableTasks(list, null), list);
  });

  it("sorts by repo with tasks without one last, in both directions", () => {
    const list = [
      task({ id: "none" }),
      task({ id: "web", repos: [{ alias: "web" }] }),
      task({ id: "api", repos: [{ alias: "api" }] }),
    ];
    assert.deepEqual(sortTableTasks(list, { column: "repo", dir: "asc" }).map((t) => t.id), ["api", "web", "none"]);
    assert.deepEqual(sortTableTasks(list, { column: "repo", dir: "desc" }).map((t) => t.id), ["web", "api", "none"]);
  });

  it("sorts priority by weight, highest first when descending", () => {
    const list = [task({ id: "n" }), task({ id: "u", priority: "urgent" }), task({ id: "l", priority: "low" })];
    assert.deepEqual(sortTableTasks(list, { column: "priority", dir: "desc" }).map((t) => t.id), ["u", "n", "l"]);
  });

  it("treats a disabled pending task as backlog and is stable on ties", () => {
    const list = [
      task({ id: "p1" }),
      task({ id: "b1", isEnabled: false }),
      task({ id: "p2" }),
    ];
    assert.deepEqual(sortTableTasks(list, { column: "status", dir: "asc" }).map((t) => t.id), ["b1", "p1", "p2"]);
  });
});

describe("helpers", () => {
  it("parses labels defensively", () => {
    assert.deepEqual(taskLabels({ labels: '["ui","bug"]' }), ["ui", "bug"]);
    assert.deepEqual(taskLabels({ labels: "oops" }), []);
    assert.deepEqual(taskLabels({ labels: null }), []);
  });

  it("derives a short upper-case key from the id", () => {
    assert.equal(taskKey("cmx9tfnvp000701rsapxpbi69"), "XPBI69");
  });
});

describe("groupTableTasks", () => {
  it("returns one section when ungrouped", () => {
    const list = [task({ id: "a" })];
    assert.deepEqual(groupTableTasks(list, "none").map((g) => g.tasks.length), [1]);
  });

  it("groups by repo, alphabetically, listing multi-repo tasks under each and No repo last", () => {
    const list = [
      task({ id: "none" }),
      task({ id: "both", repos: [{ alias: "web" }, { alias: "api" }] }),
      task({ id: "web", repos: [{ alias: "web" }] }),
    ];
    const groups = groupTableTasks(list, "repo");
    assert.deepEqual(groups.map((g) => g.label), ["api", "web", "No repo"]);
    assert.deepEqual(groups[1].tasks.map((t) => t.id), ["both", "web"]);
  });

  it("groups by status in workflow order, with backlog as its own section", () => {
    const list = [
      task({ id: "done", status: "completed" }),
      task({ id: "bl", isEnabled: false }),
      task({ id: "run", status: "running" }),
    ];
    assert.deepEqual(groupTableTasks(list, "status").map((g) => g.key), ["running", "backlog", "completed"]);
  });

  it("groups by priority, highest first", () => {
    const list = [task({ id: "n" }), task({ id: "l", priority: "low" }), task({ id: "u", priority: "urgent" })];
    assert.deepEqual(groupTableTasks(list, "priority").map((g) => g.label), ["Urgent", "Normal", "Low"]);
  });

  it("parses the saved grouping", () => {
    assert.equal(parseTableGroup("repo"), "repo");
    assert.equal(parseTableGroup("weird"), "none");
    assert.equal(parseTableGroup(null), "none");
  });
});
