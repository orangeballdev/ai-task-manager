// The "Needs attention" chip on task cards against a throwaway database: it shows only while
// something on the task waits for the user, whatever they (or the worker) did to handle it.
// The two "reported case" tests reproduce the bug: a flag used to survive the user's answer.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";
import { RUN_FLAG_FILE, RUN_FLAG_PROCESSED_FILE, buildRunFlagPromptSection } from "../run-flags";
import { attentionChip, columnFor, taskPollMs } from "../kanban-column";
import { recentRowStatus, needsUser } from "../shell";

const tmp = createTempDatabase("ctm-chip-");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let store: typeof import("../run-flags-store");
let actions: typeof import("../task-actions");
let ws: string;

before(async () => {
  prisma = (await import("../db")).prisma;
  store = await import("../run-flags-store");
  actions = await import("../task-actions");
});
beforeEach(() => { ws = fs.mkdtempSync(path.join(tmp.dir, "ws-")); });
after(async () => { await prisma.$disconnect(); tmp.cleanup(); });

const noLog = () => {};
const fresh = (id: string) => prisma.task.findUnique({ where: { id }, include: { repos: true } });
const chip = async (id: string) => attentionChip(await fresh(id))?.level ?? null;
const newTask = (data: Record<string, unknown> = {}) => prisma.task.create({ data: { title: "t", description: "d", status: "no_changes", ...data } });
const writeFlag = (reason: string, level = "attention") => fs.writeFileSync(path.join(ws, RUN_FLAG_FILE), JSON.stringify({ level, reason }));
let fp = 0;
const newRequest = (taskId: string, action = "external_tool") =>
  prisma.approvalRequest.create({ data: { taskId, taskTitle: "t", action, phase: "agent", title: "Run x", reason: "a rule", fingerprint: `f${fp++}` } });

/** A finished run that flagged its result. */
async function flaggedTask(data: Record<string, unknown> = {}, level = "attention") {
  const t = await newTask(data);
  writeFlag("OK to run `npm ci`?", level);
  await store.collectRunFlag(prisma, t, ws, noLog);
  assert.equal(await chip(t.id), level);
  return t;
}

/** What the worker does when it claims the task again, then finishes without a new flag. */
async function runAgain(id: string, during?: () => void) {
  await prisma.task.update({ where: { id }, data: { status: "running" } });
  await prisma.taskLog.create({ data: { taskId: id, content: "Resuming task: t", level: "system" } });
  const settled = await store.settleEarlierRunFlags(prisma, id, ws, noLog);
  during?.();
  await store.collectRunFlag(prisma, await fresh(id), ws, noLog);
  await prisma.task.update({ where: { id }, data: { status: "completed" } });
  return settled;
}

describe("the reported case", () => {
  it("a run asked to run a command and the user replied: the chip clears and stays away", async () => {
    const t = await flaggedTask({ status: "completed", reviewStatus: "in_review" });
    assert.equal((await actions.sendTaskMessage(t.id, "Yes, run it")).ok, true);
    assert.equal(await chip(t.id), null);
    assert.equal((await fresh(t.id)).flagLevel, null);
    await runAgain(t.id);
    assert.equal(await chip(t.id), null);
  });

  it("the parked run also wrote a flag: deciding the request doesn't bring the chip back", async () => {
    const t = await newTask({ status: "awaiting_approval" });
    const req = await newRequest(t.id);
    writeFlag("Waiting for your approval to run x");
    assert.equal((await actions.decideApprovalRequest(req.id, "approve")).ok, true);
    assert.equal(await chip(t.id), null);
    const settled = await runAgain(t.id);
    assert.equal(settled.droppedReason, "Waiting for your approval to run x");
    assert.equal(await chip(t.id), null);
    assert.equal(fs.existsSync(path.join(ws, RUN_FLAG_PROCESSED_FILE)), true);
    // The agent is told, so a finding that still holds isn't lost.
    assert.match(buildRunFlagPromptSection(ws, settled.droppedReason), /Waiting for your approval to run x/);
    assert.doesNotMatch(buildRunFlagPromptSection(ws), /previous run on this task/);
  });
});

describe("requests the task is parked on", () => {
  for (const decision of ["approve", "reject"] as const) {
    for (const action of ["external_tool", "git_push"]) {
      it(`${decision}: ${action} clears the chip`, async () => {
        const t = await newTask({ status: "awaiting_approval" });
        const req = await newRequest(t.id, action);
        assert.equal(await chip(t.id), "attention");
        const r = await actions.decideApprovalRequest(req.id, decision, "because");
        assert.equal(r.ok, true);
        assert.equal(await chip(t.id), null);
      });
    }
  }

  it("stays while a second request is open, and returns for a new one", async () => {
    const t = await newTask({ status: "awaiting_approval" });
    const [a, b] = [await newRequest(t.id), await newRequest(t.id)];
    await actions.decideApprovalRequest(a.id, "approve");
    assert.equal(await chip(t.id), "attention");
    await actions.decideApprovalRequest(b.id, "reject", "no");
    assert.equal(await chip(t.id), null);
    // The next run asks for something else.
    await newRequest(t.id);
    await prisma.task.update({ where: { id: t.id }, data: { status: "awaiting_approval" } });
    assert.equal(await chip(t.id), "attention");
  });

  it("tool request: gone while it installs, back if the download fails, gone when denied", async () => {
    const state = (status: string) => JSON.stringify({ status, items: [{ kind: "pip", name: "x", spec: "x==1", reason: "r" }], requestedAt: "2026-12-21T10:00:00Z" });
    const base = { status: "awaiting_approval", flagLevel: null };
    assert.equal(attentionChip({ ...base, toolRequest: state("pending") })?.level, "attention");
    assert.equal(attentionChip({ ...base, toolRequest: state("installing") }), null);
    assert.equal(attentionChip({ ...base, toolRequest: state("failed") })?.level, "attention");

    const t = await newTask({ status: "awaiting_approval", toolRequest: state("pending") });
    assert.equal((await actions.decideToolRequest(t.id, "deny")).ok, true);
    assert.equal(await chip(t.id), null);
  });

  for (const decision of ["approve", "revise"] as const) {
    it(`team stage: ${decision} clears the chip`, async () => {
      const teamProgress = JSON.stringify({ version: 1, teamName: "Crew", stages: [
        { memberId: "m1", name: "Planner", status: "awaiting_approval", startedAt: null, finishedAt: "2026-12-21T10:00:00Z", note: null, requiresApproval: true, output: "Plan" },
        { memberId: "m2", name: "Builder", status: "pending", startedAt: null, finishedAt: null, note: null },
      ] });
      const t = await newTask({ status: "awaiting_approval", teamProgress });
      assert.equal(await chip(t.id), "attention");
      const r = await actions.decideTeamApproval(t.id, decision, "notes");
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(await chip(t.id), null);
    });
  }

  it("cancelling the task clears it", async () => {
    const t = await newTask({ status: "awaiting_approval" });
    await newRequest(t.id);
    assert.equal((await actions.killTask(t.id)).ok, true);
    assert.equal(await chip(t.id), null);
  });
});

describe("flagged runs", () => {
  for (const resolution of ["dealt_with", "dismissed"] as const) {
    it(`${resolution} clears the chip and moves a no-changes run to Done`, async () => {
      const t = await flaggedTask({}, "urgent");
      assert.equal(columnFor(await fresh(t.id)), "in_review");
      const flag = await store.openRunFlagForTask(prisma, t.id);
      assert.equal((await actions.resolveRunFlag(flag!.id, resolution)).ok, true);
      assert.equal(await chip(t.id), null);
      assert.equal(columnFor(await fresh(t.id)), "done");
    });
  }

  it("requesting changes clears it", async () => {
    const t = await flaggedTask({ status: "completed" });
    assert.equal((await actions.requestTaskChanges(t.id, "Shorter")).ok, true);
    assert.equal((await fresh(t.id)).flagLevel, null);
  });

  it("a re-run hides it at once and closes it, and a new flag shows again", async () => {
    const t = await flaggedTask();
    await prisma.task.update({ where: { id: t.id }, data: { status: "pending" } });
    assert.equal(await chip(t.id), null);
    await runAgain(t.id);
    assert.equal(await chip(t.id), null);
    assert.equal(await prisma.runFlag.count({ where: { taskId: t.id, status: "open" } }), 0);
    await runAgain(t.id, () => writeFlag("Disk is full", "urgent"));
    assert.equal(await chip(t.id), "urgent");
  });

  it("reading the task or its flag doesn't clear it", async () => {
    const t = await flaggedTask();
    await store.openRunFlagForTask(prisma, t.id);
    await store.loadOpenRunFlags(prisma);
    assert.equal(await chip(t.id), "attention");
  });

  it("the Inbox, Recent and the board agree", async () => {
    const t = await flaggedTask();
    const inInbox = async () => (await store.loadOpenRunFlags(prisma)).some((f) => f.taskId === t.id);
    assert.equal(await inInbox(), true);
    assert.equal(needsUser(await fresh(t.id)), true);
    assert.equal(recentRowStatus(await fresh(t.id)).label, "In review");
    for (const status of ["pending", "running", "killed", "failed"]) {
      await prisma.task.update({ where: { id: t.id }, data: { status } });
      assert.equal(await chip(t.id), null, status);
      assert.equal(await inInbox(), false, status);
      assert.equal(needsUser(await fresh(t.id)), false, status);
    }
  });
});

describe("worker start-up clean-up", () => {
  it("closes flags from before the latest run, keeps the rest, and leaves updatedAt alone", async () => {
    const past = new Date(Date.now() - 3_600_000);
    const stale = await flaggedTask();
    const valid = await flaggedTask();
    const rebased = await flaggedTask({ context: "## Make Branch Mergeable\nRebase" });
    const mirrorOnly = await newTask({ flagLevel: "attention" });
    for (const t of [stale, valid, rebased]) {
      await prisma.runFlag.updateMany({ where: { taskId: t.id }, data: { lastRaisedAt: past } });
      const startedAt = t === valid ? new Date(past.getTime() - 60_000) : new Date();
      await prisma.taskLog.create({ data: { taskId: t.id, content: "Resuming task: t", level: "system", createdAt: startedAt } });
    }
    const before = (await fresh(stale.id)).updatedAt.getTime();

    assert.equal(await store.closeStaleRunFlags(prisma), 1);
    assert.equal(await chip(stale.id), null);
    assert.equal((await fresh(stale.id)).updatedAt.getTime(), before);
    assert.equal(await chip(mirrorOnly.id), null);
    assert.equal(await chip(valid.id), "attention");
    assert.equal(await chip(rebased.id), "attention");
    assert.equal(await store.closeStaleRunFlags(prisma), 0);
  });
});

it("the board polls quickly while a chip shows, and slowly rather than never otherwise", () => {
  assert.equal(taskPollMs([{ status: "no_changes", flagLevel: "attention" }]), 5_000);
  assert.equal(taskPollMs([{ status: "awaiting_approval" }]), 5_000);
  assert.equal(taskPollMs([{ status: "running" }]), 5_000);
  assert.equal(taskPollMs([{ status: "completed" }]), 30_000);
});
