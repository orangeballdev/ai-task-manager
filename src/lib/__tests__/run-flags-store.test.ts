// Flagged runs against a throwaway database: the worker's collectRunFlag() (a valid file, a
// malformed one ignored with a log line, repeat flags from one schedule updating one item), the
// Inbox items through list_inbox / get_inbox_item (urgent first, with the run's result and task),
// dealing with one (decide_inbox_item approve / reject / reply, marking the task done), and the
// guard that a task run can't close a flag.
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";
import { RUN_FLAG_FILE, RUN_FLAG_PROCESSED_FILE } from "../run-flags";
import { columnFor } from "../kanban-column";
import type { Task } from "../types";

const tmp = createTempDatabase("ctm-run-flags-");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let store: typeof import("../run-flags-store");
let actions: typeof import("../task-actions");
let config: McpServerConfig<unknown>;
let nextId = 1;
let ws: string;

async function call(name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access: "write", ctx },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text: string = result.content?.[0]?.text ?? result.message ?? "";
  let data: unknown = result.structuredContent;
  if (data === undefined) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: Boolean(result.isError) || "code" in result, data: data as any, text };
}

function writeFlag(content: unknown) {
  fs.writeFileSync(path.join(ws, RUN_FLAG_FILE), typeof content === "string" ? content : JSON.stringify(content));
}

async function newRun(data: Record<string, unknown> = {}) {
  return prisma.task.create({ data: { title: "Daily health check", description: "Check the dashboards", status: "no_changes", ...data } });
}

async function collect(task: { id: string; recurringTemplateId?: string | null }) {
  const logs: { message: string; level?: string }[] = [];
  const flag = await store.collectRunFlag(prisma, task, ws, (message, level) => { logs.push({ message, level }); });
  return { flag, logs };
}

async function fresh(id: string) {
  return prisma.task.findUnique({ where: { id }, include: { repos: true } });
}

before(async () => {
  prisma = (await import("../db")).prisma;
  store = await import("../run-flags-store");
  actions = await import("../task-actions");
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.runFlag.deleteMany({});
  await prisma.taskLog.deleteMany({});
  await prisma.task.deleteMany({});
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-flag-ws-"));
});

afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("collectRunFlag", () => {
  it("does nothing without a file (unflagged runs are unchanged)", async () => {
    const t = await newRun();
    const { flag, logs } = await collect(t);
    assert.equal(flag, null);
    assert.equal(logs.length, 0);
    assert.equal((await fresh(t.id)).flagLevel, null);
    assert.equal(columnFor(await fresh(t.id) as unknown as Task), "done");
  });

  it("records a flag, keeps the run out of Done and renames the file", async () => {
    const t = await newRun({ reviewStatus: "done" });
    writeFlag({ level: "urgent", reason: "Error rate is 12%", key: "errors" });
    const { flag, logs } = await collect(t);
    assert.equal(flag?.level, "urgent");
    assert.equal(flag?.count, 1);
    assert.equal(flag?.repeated, false);
    assert.match(logs[0].message, /Flagged for the user's attention \(urgent\): Error rate is 12%/);
    assert.ok(!fs.existsSync(path.join(ws, RUN_FLAG_FILE)));
    assert.ok(fs.existsSync(path.join(ws, RUN_FLAG_PROCESSED_FILE)));
    const after = await fresh(t.id);
    assert.equal(after.flagLevel, "urgent");
    // An old "done" no longer hides it.
    assert.equal(after.reviewStatus, null);
    assert.equal(columnFor(after as unknown as Task), "in_review");
  });

  it("ignores a malformed file with one log line", async () => {
    const t = await newRun();
    writeFlag({ level: "urgent", reason: "x", approve: "everything" });
    const { flag, logs } = await collect(t);
    assert.equal(flag, null);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "error");
    assert.match(logs[0].message, /ignored: unknown field 'approve'/);
    assert.equal(await prisma.runFlag.count(), 0);
    assert.equal((await fresh(t.id)).flagLevel, null);
  });

  it("a repeat from the same schedule updates the open item instead of adding one", async () => {
    const template = await prisma.task.create({ data: { title: "Daily health check", description: "x", isRecurringTemplate: true, cronExpression: "0 6 * * *" } });
    const day1 = await newRun({ recurringTemplateId: template.id });
    writeFlag({ level: "attention", reason: "Couldn't read the metrics" });
    const first = await collect(day1);
    const day2 = await newRun({ recurringTemplateId: template.id });
    writeFlag({ level: "urgent", reason: "Couldn't read the metrics." });
    const second = await collect(day2);
    assert.equal(second.flag?.id, first.flag?.id);
    assert.equal(second.flag?.count, 2);
    assert.equal(second.flag?.repeated, true);
    const rows = await prisma.runFlag.findMany({});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].taskId, day2.id);
    assert.equal(rows[0].level, "urgent");
    // The earlier run no longer holds it, so it goes on to Done.
    assert.equal((await fresh(day1.id)).flagLevel, null);
    assert.equal(columnFor(await fresh(day1.id) as unknown as Task), "done");
    assert.equal(columnFor(await fresh(day2.id) as unknown as Task), "in_review");

    // Another problem from the same schedule is a separate item.
    const day3 = await newRun({ recurringTemplateId: template.id });
    writeFlag({ level: "attention", reason: "Disk 91% full", key: "disk" });
    await collect(day3);
    assert.equal(await prisma.runFlag.count({ where: { status: "open" } }), 2);

    // Once dealt with, the next repeat starts a new item.
    await actions.resolveRunFlag(rows[0].id, "dealt_with");
    const day4 = await newRun({ recurringTemplateId: template.id });
    writeFlag({ level: "urgent", reason: "Couldn't read the metrics" });
    const fourth = await collect(day4);
    assert.notEqual(fourth.flag?.id, first.flag?.id);
    assert.equal(fourth.flag?.count, 1);
  });

  it("one-off tasks with the same reason stay separate", async () => {
    const a = await newRun();
    writeFlag({ level: "attention", reason: "Same thing" });
    await collect(a);
    const b = await newRun();
    writeFlag({ level: "attention", reason: "Same thing" });
    await collect(b);
    assert.equal(await prisma.runFlag.count({ where: { status: "open" } }), 2);
  });
});

describe("Inbox items (REST/MCP)", () => {
  it("lists flagged runs urgent first, with their reason, result and task", async () => {
    const calm = await newRun({ title: "Weekly report" });
    writeFlag({ level: "attention", reason: "Two invoices look duplicated" });
    await collect(calm);
    const urgent = await newRun({ title: "Daily health check" });
    await prisma.taskLog.create({ data: { taskId: urgent.id, level: "system", content: "Starting task: Daily health check" } });
    await prisma.taskLog.create({ data: { taskId: urgent.id, level: "info", content: "The database is unreachable since 03:00." } });
    writeFlag({ level: "urgent", reason: "Database unreachable" });
    await collect(urgent);
    // The urgent one was raised later here; make the calm one newer to prove urgency wins.
    await prisma.runFlag.updateMany({ where: { taskId: calm.id }, data: { lastRaisedAt: new Date(Date.now() + 60_000) } });

    const r = await call("list_inbox", {});
    assert.equal(r.isError, false, r.text);
    const flagged = r.data.items.filter((i: { kind: string }) => i.kind === "run_flag");
    assert.deepEqual(flagged.map((i: { title: string }) => i.title), ["Database unreachable", "Two invoices look duplicated"]);
    assert.equal(r.data.items[0].level, "urgent");
    assert.equal(r.data.items[0].task.id, urgent.id);
    assert.equal(r.data.items[0].result.text, "The database is unreachable since 03:00.");
    assert.equal(r.data.counts.flagged, 2);

    const only = await call("list_inbox", { type: "flagged" });
    assert.equal(only.data.items.length, 2);

    const one = await call("get_inbox_item", { id: r.data.items[0].id });
    assert.equal(one.isError, false, one.text);
    assert.deepEqual(one.data.decisions, ["approve", "reject", "reply"]);
  });

  it("marking it dealt with closes the item and lets the run go to Done", async () => {
    const t = await newRun();
    writeFlag({ level: "urgent", reason: "Database unreachable" });
    const { flag } = await collect(t);
    const id = `run_flag:${flag!.id}`;
    const d = await call("decide_inbox_item", { id, decision: "approve", feedback: "Restarted the DB" });
    assert.equal(d.isError, false, d.text);
    assert.match(d.data.message, /dealt with/);
    const row = await prisma.runFlag.findUnique({ where: { id: flag!.id } });
    assert.equal(row.status, "dealt_with");
    assert.ok(row.resolvedAt);
    assert.equal(row.resolvedNote, "Restarted the DB");
    const after = await fresh(t.id);
    assert.equal(after.flagLevel, null);
    assert.equal(columnFor(after as unknown as Task), "done");
    assert.match(after.notes ?? "", /Flag dealt with via .*Restarted the DB/);
    // Nothing else happened: the task wasn't re-queued.
    assert.equal(after.status, "no_changes");
    const list = await call("list_inbox", {});
    assert.equal(list.data.items.some((i: { id: string }) => i.id === id), false);
    // Deciding again is refused.
    const again = await actions.resolveRunFlag(flag!.id, "dismissed");
    assert.equal(again.ok, false);
  });

  it("dismissing closes it too; a refused (empty) reply keeps it open", async () => {
    const t = await newRun();
    writeFlag({ level: "attention", reason: "Slow queries" });
    const { flag } = await collect(t);
    const id = `run_flag:${flag!.id}`;
    const reply = await call("decide_inbox_item", { id, decision: "reply" });
    assert.equal(reply.isError, true);
    assert.equal((await prisma.runFlag.findUnique({ where: { id: flag!.id } })).status, "open");
    const d = await call("decide_inbox_item", { id, decision: "reject" });
    assert.equal(d.isError, false, d.text);
    assert.equal((await prisma.runFlag.findUnique({ where: { id: flag!.id } })).status, "dismissed");
    assert.equal((await fresh(t.id)).flagLevel, null);
  });

  it("marking the task done deals with its flag", async () => {
    const t = await newRun();
    writeFlag({ level: "attention", reason: "Slow queries" });
    const { flag } = await collect(t);
    const r = await actions.reviewTask(t.id, "approve", null, "Board");
    assert.equal(r.ok, true);
    const row = await prisma.runFlag.findUnique({ where: { id: flag!.id } });
    assert.equal(row.status, "dealt_with");
    assert.match(row.resolvedVia, /Marked done via Board/);
    assert.equal((await fresh(t.id)).flagLevel, null);
  });

  it("a task run can't close a flag, not even another task's", async () => {
    const t = await newRun();
    writeFlag({ level: "urgent", reason: "Database unreachable" });
    const { flag } = await collect(t);
    const other = await newRun({ title: "Another task", status: "running" });
    for (const caller of [t.id, other.id]) {
      const d = await call("decide_inbox_item", { id: `run_flag:${flag!.id}`, decision: "approve" }, { callerTaskId: caller });
      assert.equal(d.isError, true, caller);
    }
    assert.equal((await prisma.runFlag.findUnique({ where: { id: flag!.id } })).status, "open");
  });
});
