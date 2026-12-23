// Flagged runs, pure rules: parsing `.needs-attention.json` strictly (limits, unknown fields, wrong
// types), the problem key, which open flag a new one updates (own task, same schedule + problem),
// board placement of flagged and unflagged runs, the Inbox item, urgent-first order and day groups.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RUN_FLAG_FILE_BYTES,
  MAX_RUN_FLAG_KEY_CHARS,
  MAX_RUN_FLAG_REASON_CHARS,
  RUN_FLAG_FILE,
  buildRunFlagPromptSection,
  hasOpenFlag,
  parseRunFlagFile,
  planRunFlag,
  runFlagKey,
  runFlagNotice,
  runFlagSubjectPrefix,
} from "../run-flags";
import { columnFor, hasNothingToReview } from "../kanban-column";
import { groupByDay, inboxCounts, inboxSummary, runFlagItem, sortInbox, type InboxItem, type InboxTaskRow } from "../inbox";
import type { Task } from "../types";

const ok = (raw: unknown) => parseRunFlagFile(typeof raw === "string" ? raw : JSON.stringify(raw));

describe("parseRunFlagFile", () => {
  it("accepts level + reason, with an optional key", () => {
    assert.deepEqual(ok({ level: "urgent", reason: "Checkout errors at 12%", key: "checkout-errors" }), {
      flag: { level: "urgent", reason: "Checkout errors at 12%", key: "checkout-errors" },
      error: null,
    });
    assert.deepEqual(ok({ level: "attention", reason: "  Couldn't read\n the metrics  " }).flag, { level: "attention", reason: "Couldn't read the metrics", key: null });
    assert.equal(ok({ level: "attention", reason: "x", key: null }).flag?.key, null);
    assert.equal(ok({ level: "attention", reason: "x", key: "  " }).flag?.key, null);
  });

  it("ignores invalid JSON, arrays and non-objects", () => {
    for (const raw of ["not json", "[]", JSON.stringify([{ level: "urgent", reason: "x" }]), "null", "\"urgent\"", "42"]) {
      const r = parseRunFlagFile(raw);
      assert.equal(r.flag, null, raw);
      assert.match(r.error ?? "", new RegExp(`^\\${RUN_FLAG_FILE} ignored: `));
    }
  });

  it("rejects unknown fields, bad levels and wrong types", () => {
    assert.match(ok({ level: "urgent", reason: "x", approve: true }).error ?? "", /unknown field 'approve'/);
    assert.match(ok({ level: "critical", reason: "x" }).error ?? "", /'level' must be/);
    assert.match(ok({ reason: "x" }).error ?? "", /'level' must be/);
    assert.match(ok({ level: "urgent", reason: 5 }).error ?? "", /'reason' must be a string/);
    assert.match(ok({ level: "urgent", reason: "   " }).error ?? "", /'reason' is empty/);
    assert.match(ok({ level: "urgent", reason: "x", key: 3 }).error ?? "", /'key' must be a string/);
    assert.match(ok({ level: "urgent", reason: "x", key: "Disk Space!" }).error ?? "", /lowercase/);
  });

  it("enforces the length limits", () => {
    assert.ok(ok({ level: "urgent", reason: "a".repeat(MAX_RUN_FLAG_REASON_CHARS) }).flag);
    assert.match(ok({ level: "urgent", reason: "a".repeat(MAX_RUN_FLAG_REASON_CHARS + 1) }).error ?? "", /limit is 300/);
    assert.ok(ok({ level: "urgent", reason: "x", key: "k".repeat(MAX_RUN_FLAG_KEY_CHARS) }).flag);
    assert.match(ok({ level: "urgent", reason: "x", key: "k".repeat(MAX_RUN_FLAG_KEY_CHARS + 1) }).error ?? "", /longer than/);
    const big = JSON.stringify({ level: "urgent", reason: "x", key: "k" }) + " ".repeat(MAX_RUN_FLAG_FILE_BYTES);
    assert.match(parseRunFlagFile(big).error ?? "", /larger than/);
  });
});

describe("runFlagKey", () => {
  it("uses the agent's key, else the normalised reason", () => {
    assert.equal(runFlagKey({ key: "disk", reason: "Disk 91% full" }), "disk");
    assert.equal(runFlagKey({ key: null, reason: "Couldn't read the  Metrics." }), "couldn't read the metrics");
    assert.equal(runFlagKey({ key: null, reason: "Couldn't read the metrics" }), runFlagKey({ key: null, reason: "couldn't READ the metrics!" }));
  });
});

describe("planRunFlag (repeat flags from one schedule)", () => {
  const open = [
    { id: "f1", taskId: "run1", scheduleId: "sched", key: "db-down" },
    { id: "f2", taskId: "other", scheduleId: null, key: "db-down" },
  ];
  it("updates the schedule's open flag for the same problem, moving it to the new run", () => {
    assert.deepEqual(planRunFlag({ taskId: "run2", scheduleId: "sched", key: "db-down" }, open), { kind: "update", flagId: "f1", fromTaskId: "run1" });
  });
  it("creates a new flag for another problem, another schedule or a one-off task", () => {
    assert.deepEqual(planRunFlag({ taskId: "run2", scheduleId: "sched", key: "disk" }, open), { kind: "create" });
    assert.deepEqual(planRunFlag({ taskId: "run2", scheduleId: "other-sched", key: "db-down" }, open), { kind: "create" });
    assert.deepEqual(planRunFlag({ taskId: "run2", scheduleId: null, key: "db-down" }, open), { kind: "create" });
  });
  it("a run that already holds an open flag updates its own", () => {
    assert.deepEqual(planRunFlag({ taskId: "other", scheduleId: null, key: "anything" }, open), { kind: "update", flagId: "f2", fromTaskId: null });
  });
});

describe("notifications and prompt", () => {
  it("says the run was flagged", () => {
    assert.equal(runFlagNotice({ level: "urgent", reason: "DB down" }), "URGENT: this run was flagged for your attention: DB down");
    assert.equal(runFlagNotice({ level: "attention", reason: "DB slow", count: 3 }), "This run was flagged for your attention (raised by 3 runs): DB slow");
    assert.equal(runFlagSubjectPrefix("urgent"), "[Urgent] ");
    assert.equal(runFlagSubjectPrefix("attention"), "[Needs attention] ");
  });
  it("the prompt section names the file, the limit and what flagging doesn't do", () => {
    const s = buildRunFlagPromptSection("/workspaces/t1/");
    assert.match(s, /\/workspaces\/t1\/\.needs-attention\.json/);
    assert.match(s, /at most 300 characters/);
    assert.match(s, /Never flag a routine "all is well"/);
    assert.match(s, /doesn't approve anything, change what this task may do or start any other work/);
  });
});

function boardTask(p: Partial<Task> = {}): Task {
  return { id: "t1", status: "no_changes", reviewStatus: null, prUrl: null, prUrls: null, repos: [], ...p } as unknown as Task;
}

describe("board placement", () => {
  it("unflagged runs behave exactly as before", () => {
    assert.equal(hasOpenFlag(boardTask()), false);
    assert.equal(hasOpenFlag(boardTask({ flagLevel: "urgent" })), true);
    // It's about a finished result: a task that moved on, however it did, shows no flag.
    for (const status of ["pending", "running", "awaiting_approval", "killed", "failed"] as const) {
      assert.equal(hasOpenFlag(boardTask({ flagLevel: "urgent", status })), false, status);
    }
    assert.equal(columnFor(boardTask()), "done");
    assert.equal(columnFor(boardTask({ reviewStatus: "in_review" })), "done");
    assert.equal(columnFor(boardTask({ status: "completed" })), "in_review");
    assert.equal(columnFor(boardTask({ flagLevel: null })), "done");
    assert.equal(hasNothingToReview(boardTask()), true);
  });
  it("a flagged no_changes run stays In Review until dealt with", () => {
    assert.equal(columnFor(boardTask({ flagLevel: "attention" })), "in_review");
    assert.equal(columnFor(boardTask({ flagLevel: "urgent" })), "in_review");
    assert.equal(hasNothingToReview(boardTask({ flagLevel: "urgent" })), false);
    // Dealt with: the flag is cleared and it goes to Done.
    assert.equal(columnFor(boardTask({ flagLevel: null })), "done");
  });
  it("a flagged completed run is In Review; marking it done wins; a re-run is active again", () => {
    assert.equal(columnFor(boardTask({ status: "completed", flagLevel: "urgent" })), "in_review");
    assert.equal(columnFor(boardTask({ flagLevel: "urgent", reviewStatus: "done" })), "done");
    assert.equal(columnFor(boardTask({ flagLevel: "urgent", status: "pending" })), "todo");
    assert.equal(columnFor(boardTask({ flagLevel: "urgent", status: "failed" })), "todo");
  });
  it("an unknown level doesn't count as a flag", () => {
    assert.equal(columnFor(boardTask({ flagLevel: "bogus" })), "done");
  });
});

const TASK: InboxTaskRow = {
  id: "t1", title: "Daily health check", workload: "coding", status: "no_changes", reviewStatus: null, prSummary: null, prUrl: null,
  teamProgress: null, toolRequest: null, agentId: null, updatedAt: new Date("2026-12-21T09:00:00Z"), repos: [{ alias: "api" }],
};

const flag = (p: Partial<Parameters<typeof runFlagItem>[0]> = {}) => ({
  id: "f1", taskId: "t1", scheduleId: "sched", level: "attention", reason: "Couldn't read the metrics", count: 1,
  firstRaisedAt: new Date("2026-12-20T06:00:00Z"), lastRaisedAt: new Date("2026-12-21T06:00:00Z"), ...p,
});

describe("runFlagItem", () => {
  it("shows the reason, the task link and dealt-with / dismiss / reply", () => {
    const it0 = runFlagItem(flag(), TASK, null);
    assert.equal(it0.id, "run_flag:f1");
    assert.equal(it0.kind, "run_flag");
    assert.equal(it0.type, "flagged");
    assert.equal(it0.title, "Couldn't read the metrics");
    assert.equal(it0.level, "attention");
    assert.equal(it0.tone, "needs");
    assert.equal(it0.task?.href, "/tasks/t1");
    assert.equal(it0.href, "/tasks/t1");
    assert.deepEqual(it0.repos, ["api"]);
    assert.equal(it0.actions.primary?.label, "Mark as dealt with");
    assert.equal(it0.actions.secondary.label, "Dismiss");
    assert.equal(it0.actions.reply?.decision, "reply");
    assert.equal(it0.createdAt, "2026-12-21T06:00:00.000Z");
    assert.match(it0.body ?? "", /doesn't approve, re-run or start anything/);
  });
  it("urgent and repeated flags say so", () => {
    const it1 = runFlagItem(flag({ level: "urgent", count: 3 }), TASK, null);
    assert.equal(it1.level, "urgent");
    assert.equal(it1.tone, "bad");
    assert.equal(it1.tag, "Urgent · 3×");
    assert.match(it1.summary, /Raised by 3 runs since 2026-12-20/);
  });
  it("counts as flagged", () => {
    const c = inboxCounts([runFlagItem(flag(), TASK, null)]);
    assert.equal(c.flagged, 1);
    assert.match(inboxSummary(c), /1 flagged/);
  });
});

describe("Inbox order", () => {
  const plain = (id: string, createdAt: string) => ({ id, createdAt, level: undefined }) as unknown as InboxItem;
  it("puts urgent items first, then newest first", () => {
    const urgentOld = runFlagItem(flag({ id: "u", level: "urgent", lastRaisedAt: new Date("2026-12-01T00:00:00Z") }), TASK, null);
    const attention = runFlagItem(flag({ id: "a", lastRaisedAt: new Date("2026-12-21T12:00:00Z") }), TASK, null);
    const newest = plain("x", "2026-12-21T14:00:00.000Z");
    const order = sortInbox([newest, attention, urgentOld]).map((i) => i.id);
    assert.deepEqual(order, ["run_flag:u", "x", "run_flag:a"]);
  });
  it("urgent items get their own group at the top", () => {
    const urgent = runFlagItem(flag({ id: "u", level: "urgent", lastRaisedAt: new Date("2026-12-01T00:00:00Z") }), TASK, null);
    const today = plain("x", "2026-12-21T14:00:00");
    const groups = groupByDay(sortInbox([today, urgent]), new Date("2026-12-21T15:00:00"));
    assert.deepEqual(groups.map((g) => g.label), ["Urgent", "Today"]);
  });
});
