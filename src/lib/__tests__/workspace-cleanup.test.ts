// Freeing finished tasks' clones: the pure rules, then real git clones in a temp workspace root —
// above all that a clone holding anything origin doesn't have is never removed.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createTempDatabase } from "./helpers/temp-db";
import { isCloneDisposable, isDoneWithClones, parseWorkspaceRetentionHours } from "../workspace-cleanup";

const tmp = createTempDatabase("ctm-ws-");
const root = path.join(tmp.dir, "workspaces");
const origin = path.join(tmp.dir, "origin.git");
process.env.WORKSPACES_PATH = root;

type Store = typeof import("../workspace-cleanup-store");
let store: Store;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;

const HOUR = 3_600_000;
const later = (h: number) => new Date(Date.now() + h * HOUR);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString();

before(async () => {
  const seed = path.join(tmp.dir, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
  fs.writeFileSync(path.join(seed, ".gitignore"), "node_modules\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(tmp.dir, "clone", "-q", "--bare", seed, origin);
  store = await import("../workspace-cleanup-store");
  prisma = (await import("../db")).prisma;
});

beforeEach(async () => {
  await prisma.agentCycle.deleteMany({});
  await prisma.agent.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.setting.deleteMany({});
  fs.rmSync(root, { recursive: true, force: true });
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

/** A task with a shallow clone on its own branch, set up like the worker does. */
async function taskWithClone(data: Record<string, unknown> = {}) {
  const task = await prisma.task.create({ data: { title: "t", description: "d", status: "completed", repos: { create: [{ alias: "api", url: origin }] }, ...data } });
  const ws = path.join(root, task.id);
  const dir = path.join(ws, "api");
  fs.mkdirSync(path.join(ws, "output"), { recursive: true });
  fs.writeFileSync(path.join(ws, "output", "report.md"), "keep me");
  git(ws, "clone", "-q", "--depth", "1", `file://${origin}`, "api");
  git(dir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(dir, "checkout", "-qb", `agent/${task.id}`);
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "node_modules", "x.js"), "x");
  return { id: task.id as string, ws, dir };
}

const commit = (dir: string) => {
  fs.appendFileSync(path.join(dir, "a.txt"), "two\n");
  git(dir, "commit", "-qam", "work");
};

describe("rules", () => {
  const now = new Date("2026-12-22T12:00:00Z");
  const done = { status: "completed", isRecurringTemplate: false, lastActiveAt: new Date(now.getTime() - 2 * HOUR), cycle: "none" as const };

  it("waits for the retention period, and always for the worker to wrap up", () => {
    assert.equal(isDoneWithClones(done, HOUR, now), true);
    assert.equal(isDoneWithClones(done, 3 * HOUR, now), false);
    assert.equal(isDoneWithClones(done, null, now), true);
    assert.equal(isDoneWithClones({ ...done, lastActiveAt: now }, null, now), false);
  });

  it("only finished tasks, and planning runs once their cycle ended", () => {
    for (const status of ["pending", "running", "paused", "throttled", "awaiting_approval"]) assert.equal(isDoneWithClones({ ...done, status }, null, now), false, status);
    assert.equal(isDoneWithClones({ ...done, cycle: "open" }, null, now), false);
    assert.equal(isDoneWithClones({ ...done, cycle: "ended" }, 24 * HOUR, now), true);
  });

  it("an unanswered git question keeps the clone, except for read-only runs", () => {
    const clean = { dirty: false, unpushedCommits: 0, stashes: 0 };
    assert.equal(isCloneDisposable("repository", clean), true);
    for (const bad of [{ dirty: null }, { dirty: true }, { unpushedCommits: null }, { unpushedCommits: 1 }, { stashes: 1 }, { stashes: null }]) {
      assert.equal(isCloneDisposable("repository", { ...clean, ...bad }), false, JSON.stringify(bad));
    }
    assert.equal(isCloneDisposable("result", { dirty: true, unpushedCommits: null, stashes: null }), true);
  });

  it("reads the setting", () => {
    assert.equal(parseWorkspaceRetentionHours(undefined), 24);
    assert.equal(parseWorkspaceRetentionHours("junk"), 24);
    assert.equal(parseWorkspaceRetentionHours("-1"), 24);
    assert.equal(parseWorkspaceRetentionHours("0"), 0);
    assert.equal(parseWorkspaceRetentionHours("72"), 72);
  });
});

describe("sweepWorkspaces", () => {
  it("frees a pushed clone after the retention period and keeps the task and its output", async () => {
    const t = await taskWithClone();
    commit(t.dir);
    git(t.dir, "push", "-q", "origin", "HEAD");
    assert.equal(await store.sweepWorkspaces(prisma, later(23)), 0);
    assert.equal(await store.sweepWorkspaces(prisma, later(25)), 1);
    assert.equal(fs.existsSync(t.dir), false);
    assert.deepEqual(fs.readdirSync(t.ws), ["output"]);
    assert.equal((await prisma.task.findUnique({ where: { id: t.id } })).status, "completed");
  });

  it("never removes work that isn't on origin", async () => {
    const committed = await taskWithClone();
    commit(committed.dir);
    const dirty = await taskWithClone({ status: "failed" });
    fs.appendFileSync(path.join(dirty.dir, "a.txt"), "wip");
    const untracked = await taskWithClone({ status: "killed" });
    fs.writeFileSync(path.join(untracked.dir, "new.txt"), "new");
    const stashed = await taskWithClone();
    fs.appendFileSync(path.join(stashed.dir, "a.txt"), "wip");
    git(stashed.dir, "stash", "-q");
    const otherBranch = await taskWithClone();
    commit(otherBranch.dir);
    git(otherBranch.dir, "checkout", "-q", "main");
    const broken = await taskWithClone();
    fs.rmSync(path.join(broken.dir, ".git", "HEAD"));

    assert.deepEqual(await store.findFreeableClones(prisma, null, later(100)), { freeable: [], kept: 6 });
    assert.equal(await store.sweepWorkspaces(prisma, later(100)), 0);
    for (const t of [committed, dirty, untracked, stashed, otherBranch, broken]) assert.ok(fs.existsSync(t.dir));
  });

  it("leaves unfinished tasks alone, also when one restarts after the scan", async () => {
    const paused = await taskWithClone({ status: "throttled" });
    const restarted = await taskWithClone();
    const { freeable } = await store.findFreeableClones(prisma, null, later(1));
    assert.deepEqual(freeable.map((c) => c.taskId), [restarted.id]);
    await prisma.task.update({ where: { id: restarted.id }, data: { status: "pending" } });
    assert.equal(await store.removeClones(prisma, freeable), 0);
    assert.ok(fs.existsSync(paused.dir) && fs.existsSync(restarted.dir));
  });

  it("frees an agent's planning run soon after its cycle ended, not before", async () => {
    const agent = await prisma.agent.create({ data: { name: "a", goal: "g" } });
    const t = await taskWithClone({ agentId: agent.id, labels: '["agent-cycle"]', outputType: "result" });
    const cycle = await prisma.agentCycle.create({ data: { agentId: agent.id, trigger: "manual", status: "planning", taskId: t.id } });
    assert.equal(await store.sweepWorkspaces(prisma, later(48)), 0);
    await prisma.agentCycle.update({ where: { id: cycle.id }, data: { status: "completed" } });
    assert.equal(await store.sweepWorkspaces(prisma, later(1)), 1);
  });

  it("does nothing when switched off, and never follows a link out of the workspace", async () => {
    const t = await taskWithClone();
    await prisma.setting.create({ data: { key: "workspace_retention_hours", value: "0" } });
    assert.equal(await store.sweepWorkspaces(prisma, later(1000)), 0);
    const outside = path.join(tmp.dir, "outside");
    fs.renameSync(t.dir, outside);
    fs.symlinkSync(outside, t.dir);
    assert.deepEqual(await store.findFreeableClones(prisma, null, later(1)), { freeable: [], kept: 0 });
    assert.ok(fs.existsSync(path.join(outside, "a.txt")));
  });

  it("reports the space and finishes an interrupted removal", async () => {
    const t = await taskWithClone();
    fs.mkdirSync(path.join(t.ws, ".removing-api"));
    const { freeable } = await store.findFreeableClones(prisma, null, later(1));
    assert.ok((await store.sizeOfClones(freeable)) > 0);
    assert.equal(fs.existsSync(path.join(t.ws, ".removing-api")), false);
  });
});
