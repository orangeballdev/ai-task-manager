// Chat history management, pure half (src/lib/assistant-history.ts): bulk delete request
// parsing, the cutoff, the per-user auto-delete setting, and the sidebar's bookkeeping.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  afterDeletion,
  autoDeleteSettingKey,
  bulkDeleteConfirmation,
  conversationsOlderThan,
  cutoffForDays,
  describeDays,
  MAX_HISTORY_DAYS,
  parseAutoDeleteInput,
  parseAutoDeleteSetting,
  parseBulkDelete,
  parseHistoryDays,
} from "../assistant-history";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

test("parseHistoryDays accepts whole days in range only", () => {
  assert.equal(parseHistoryDays(7), 7);
  assert.equal(parseHistoryDays("30"), 30);
  assert.equal(parseHistoryDays(MAX_HISTORY_DAYS), MAX_HISTORY_DAYS);
  for (const bad of [0, -1, 1.5, MAX_HISTORY_DAYS + 1, "", " ", "abc", null, undefined, true, {}, NaN, Infinity]) {
    assert.equal(parseHistoryDays(bad), null, String(bad));
  }
});

test("cutoffForDays goes back whole days from now", () => {
  assert.equal(cutoffForDays(7, NOW).getTime(), NOW.getTime() - 7 * DAY);
});

test("parseBulkDelete: all, olderThanDays or before — exactly one", () => {
  assert.deepEqual(parseBulkDelete({ all: true }, NOW), { ok: true, scope: { kind: "all" } });
  assert.deepEqual(parseBulkDelete({ olderThanDays: 30 }, NOW), { ok: true, scope: { kind: "before", before: new Date(NOW.getTime() - 30 * DAY) } });
  assert.deepEqual(parseBulkDelete({ before: "2026-01-01T00:00:00Z" }, NOW), { ok: true, scope: { kind: "before", before: new Date("2026-01-01T00:00:00Z") } });
});

test("parseBulkDelete refuses an empty, ambiguous or invalid request (no accidental wipe)", () => {
  for (const bad of [undefined, null, {}, [], "all", { all: false }, { all: "true" }, { all: true, olderThanDays: 7 }, { olderThanDays: 0 }, { olderThanDays: "x" }, { before: "not a date" }, { before: 5 }]) {
    const r = parseBulkDelete(bad, NOW);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
});

test("the auto-delete setting is per user, and defaults to never", () => {
  assert.equal(autoDeleteSettingKey("user_1"), "chat_auto_delete_days:user_1");
  assert.equal(autoDeleteSettingKey(null), "chat_auto_delete_days");
  assert.notEqual(autoDeleteSettingKey("a"), autoDeleteSettingKey("b"));
  assert.equal(parseAutoDeleteSetting(undefined), null);
  assert.equal(parseAutoDeleteSetting(null), null);
  assert.equal(parseAutoDeleteSetting("never"), null);
  assert.equal(parseAutoDeleteSetting("0"), null);
  assert.equal(parseAutoDeleteSetting("junk"), null);
  assert.equal(parseAutoDeleteSetting("90"), 90);
});

test("parseAutoDeleteInput: null / never / 0 = off, days = on, anything else invalid", () => {
  assert.equal(parseAutoDeleteInput(null), null);
  assert.equal(parseAutoDeleteInput("never"), null);
  assert.equal(parseAutoDeleteInput(0), null);
  assert.equal(parseAutoDeleteInput(30), 30);
  assert.equal(parseAutoDeleteInput("7"), 7);
  assert.equal(parseAutoDeleteInput(undefined), undefined);
  assert.equal(parseAutoDeleteInput(-3), undefined);
  assert.equal(parseAutoDeleteInput("soon"), undefined);
});

test("describeDays", () => {
  assert.equal(describeDays(1), "1 day");
  assert.equal(describeDays(30), "30 days");
  assert.equal(describeDays(null), "never");
});

test("afterDeletion drops the deleted chats and says whether the open one went", () => {
  const list = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(afterDeletion(list, ["b"], "a"), { conversations: [{ id: "a" }, { id: "c" }], activeDeleted: false });
  assert.deepEqual(afterDeletion(list, ["a", "c"], "a"), { conversations: [{ id: "b" }], activeDeleted: true });
  assert.deepEqual(afterDeletion(list, ["a"], null), { conversations: [{ id: "b" }, { id: "c" }], activeDeleted: false });
  assert.deepEqual(afterDeletion(list, [], "a").activeDeleted, false);
});

test("conversationsOlderThan picks chats last active before the cutoff", () => {
  const list = [
    { id: "new", updatedAt: new Date(NOW.getTime() - 1 * DAY).toISOString() },
    { id: "week", updatedAt: new Date(NOW.getTime() - 8 * DAY).toISOString() },
    { id: "old", updatedAt: new Date(NOW.getTime() - 100 * DAY).toISOString() },
  ];
  assert.deepEqual(conversationsOlderThan(list, 7, NOW).map((c) => c.id), ["week", "old"]);
  assert.deepEqual(conversationsOlderThan(list, 90, NOW).map((c) => c.id), ["old"]);
  assert.deepEqual(conversationsOlderThan(list, 365, NOW), []);
});

test("bulkDeleteConfirmation names what goes", () => {
  const all = bulkDeleteConfirmation({ kind: "all" }, 12);
  assert.equal(all.title, "Delete all chats?");
  assert.equal(all.confirmLabel, "Delete all");
  const older = bulkDeleteConfirmation({ kind: "olderThan", days: 30 }, 1);
  assert.equal(older.title, "Delete chats older than 30 days?");
  assert.match(older.description, /\(1 chat\)/);
  assert.match(bulkDeleteConfirmation({ kind: "olderThan", days: 7 }, 3).description, /\(3 chats\)/);
});
