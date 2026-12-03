import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCESS_THROTTLE_MS, idsNeedingAccessUpdate, recordFileAccess } from "../file-access";
import { sortFileEntries } from "../file-sort";

const now = new Date("2026-12-03T12:00:00Z");

test("never-accessed and stale rows are updated, recent ones are throttled", () => {
  const rows = [
    { id: "never", lastAccessedAt: null },
    { id: "recent", lastAccessedAt: new Date(now.getTime() - 1000), lastAccessedBy: "user" },
    { id: "stale", lastAccessedAt: new Date(now.getTime() - ACCESS_THROTTLE_MS), lastAccessedBy: "user" },
  ];
  assert.deepEqual(idsNeedingAccessUpdate(rows, "user", now), ["never", "stale"]);
});

test("a different accessor is always recorded", () => {
  const rows = [{ id: "a", lastAccessedAt: new Date(now.getTime() - 1000), lastAccessedBy: "agent" }];
  assert.deepEqual(idsNeedingAccessUpdate(rows, "user", now), ["a"]);
  assert.deepEqual(idsNeedingAccessUpdate(rows, "agent", now), []);
});

test("recording keeps updatedAt and never throws", async () => {
  const updated = new Date("2026-01-01T00:00:00Z");
  const calls: unknown[] = [];
  const prisma = {
    file: {
      findMany: async () => [{ id: "f1", lastAccessedAt: null, lastAccessedBy: null, updatedAt: updated }],
      update: async (args: unknown) => { calls.push(args); },
    },
  };
  await recordFileAccess(prisma, ["f1", "f1"], "agent", now);
  assert.deepEqual(calls, [{ where: { id: "f1" }, data: { lastAccessedAt: now, lastAccessedBy: "agent", updatedAt: updated } }]);
  await recordFileAccess({ file: { findMany: async () => { throw new Error("db down"); } } }, ["x"], "user", now);
});

test("sorting by last accessed puts the most recent first and never-accessed last", () => {
  const entries = [
    { name: "a", isFolder: false, lastAccessedAt: null },
    { name: "b", isFolder: false, lastAccessedAt: "2026-12-01T00:00:00Z" },
    { name: "c", isFolder: false, lastAccessedAt: "2026-12-02T00:00:00Z" },
  ];
  assert.deepEqual(sortFileEntries(entries, { key: "accessed", dir: "desc" }).map((e) => e.name), ["c", "b", "a"]);
});
