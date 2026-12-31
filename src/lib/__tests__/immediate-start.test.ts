// "Start immediately" against a throwaway database: who may use it, what it clears, what the
// worker's queries and claim make of the mark, and that ordinary starts are unchanged. The
// limits themselves are the worker's: `pickNormalTasks` below repeats its selection with the
// same functions, to show what a full limit does to a normal task and not to a marked one.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";
import { bypassedLimits, clearsImmediateStart, immediateStartMessage, tasksSharingRepos, waitsCleared, type LimitSnapshot } from "../immediate-start";
import { availableTaskSlots, buildRepoConcurrencyLimits, countTasksPerRepo, selectTasksWithinRepoLimits } from "../repo-concurrency";
import { runnableTaskWhere } from "../review-only";

const tmp = createTempDatabase("ctm-immediate-");
const WEB = "https://github.com/acme/web.git";
const HOUR = 3_600_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let actions: typeof import("../task-actions");
let store: typeof import("../immediate-start-store");
let config: McpServerConfig<unknown>;
let nextId = 1;

async function call(name: string, args: Record<string, unknown>) {
  const res = await handleMcpMessage({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, config, { access: "write", ctx: {} });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  return { isError: Boolean(result.isError) || "code" in result, text: (result.content?.[0]?.text ?? result.message ?? "") as string };
}

async function newTask(title: string, data: Record<string, unknown> = {}, url: string | null = WEB) {
  return prisma.task.create({
    data: { title, description: "Do it", ...data, ...(url ? { repos: { create: [{ alias: "web", url, branch: "main" }] } } : {}) },
  });
}
const get = (id: string) => prisma.task.findUnique({ where: { id } });
const logs = async (id: string): Promise<string[]> =>
  (await prisma.taskLog.findMany({ where: { taskId: id }, orderBy: { id: "asc" } })).map((l: { content: string }) => l.content);
const setSetting = (key: string, value: string) => prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
const capWeb = (maxConcurrentTasks: number) =>
  setSetting("saved_repo_presets", JSON.stringify([{ id: "web", name: "web", url: WEB, defaultBranch: "main", maxConcurrentTasks }]));

/** Ids the worker's immediate pass would start, given what it's already running. */
async function pickImmediateTasks(runningIds: string[] = []): Promise<string[]> {
  return (await prisma.task.findMany({ where: store.immediateTaskWhere(new Date(), runningIds) })).map((t: { id: string }) => t.id);
}

/** Ids the worker's normal pass would start. */
async function pickNormalTasks(runningIds: string[], globalLimit: number, repoLimit?: number): Promise<string[]> {
  const candidates = await prisma.task.findMany({ where: { ...runnableTaskWhere(new Date(), runningIds), startImmediatelyAt: null }, include: { repos: true } });
  const running = await prisma.task.findMany({ where: { status: "running" }, include: { repos: true } });
  return selectTasksWithinRepoLimits(candidates as { id: string; repos: { url: string }[] }[], {
    limits: buildRepoConcurrencyLimits([{ url: WEB, maxConcurrentTasks: repoLimit }]),
    running: countTasksPerRepo(running),
    availableSlots: availableTaskSlots(globalLimit, runningIds, new Set()),
  }).selected.map((t) => t.id);
}

async function startNow(id: string) {
  const res = await actions.startTask(id, { immediate: true });
  assert.ok(res.ok, res.ok ? "" : res.message);
  return res.value.task;
}
async function refused(id: string, code: string) {
  const before = await get(id);
  const res = await actions.startTask(id, { immediate: true });
  assert.equal(res.ok, false);
  if (res.ok) throw new Error("unreachable");
  assert.equal(res.status, 409);
  assert.equal(res.code, code);
  const now = await get(id);
  assert.equal(now.status, before.status, "a refusal changes nothing");
  assert.equal(now.startImmediatelyAt, null);
  return res.message;
}

before(async () => {
  prisma = (await import("../db")).prisma;
  actions = await import("../task-actions");
  store = await import("../immediate-start-store");
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.taskLog.deleteMany({});
  await prisma.taskRepo.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.agent.deleteMany({});
  await prisma.setting.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("starting past the limits", () => {
  it("starts while the global limit is full, and says so", async () => {
    await setSetting("concurrent_tasks", "1");
    const busy = await newTask("Busy", { status: "running" }, "https://github.com/acme/api.git");
    const task = await newTask("Hotfix");
    assert.deepEqual(await pickNormalTasks([busy.id], 1), [], "a normal task waits");

    await startNow(task.id);
    assert.deepEqual(await pickImmediateTasks([busy.id]), [task.id]);
    assert.deepEqual(await store.claimTask(prisma, task.id, "w1"), { claimed: true, immediate: true });
    assert.deepEqual(await store.limitsBypassedBy(prisma, task.id, [busy.id, task.id]), ["the global limit (1 running, 1 allowed)"]);
    assert.equal((await get(busy.id)).status, "running", "the running task is left alone");
    assert.equal((await prisma.setting.findUnique({ where: { key: "concurrent_tasks" } })).value, "1");
  });

  it("starts while the repository's cap is full, and then counts against it", async () => {
    await setSetting("concurrent_tasks", "5");
    await capWeb(1);
    const busy = await newTask("Busy", { status: "running" });
    const task = await newTask("Hotfix");
    assert.deepEqual(await pickNormalTasks([busy.id], 5, 1), []);

    await startNow(task.id);
    assert.deepEqual(await pickImmediateTasks([busy.id]), [task.id]);
    await store.claimTask(prisma, task.id, "w1");
    const bypassed = await store.limitsBypassedBy(prisma, task.id, [busy.id, task.id]);
    assert.equal(bypassed.length, 1);
    assert.match(bypassed[0], /^the limit for .*acme\/web \(1 running, 1 allowed\)$/);

    await prisma.task.update({ where: { id: busy.id }, data: { status: "completed" } });
    await newTask("Normal");
    assert.deepEqual(await pickNormalTasks([task.id], 5, 1), [], "the immediate run still holds the slot");
    assert.deepEqual(await pickNormalTasks([task.id], 1), []);
  });

  it("goes ahead of higher-priority tasks without changing its own priority", async () => {
    await setSetting("concurrent_tasks", "5");
    await newTask("Urgent", { priority: "urgent", position: 0 });
    const task = await newTask("Small thing", { priority: "low", position: 9 });
    await startNow(task.id);
    await store.claimTask(prisma, task.id, "w1");
    assert.deepEqual(await store.limitsBypassedBy(prisma, task.id, [task.id]), ["the queue (1 task ahead)"]);
    const row = await get(task.id);
    assert.deepEqual([row.priority, row.position], ["low", 9]);
  });

  it("counts the hourly start limit as bypassed only when it's used up", async () => {
    await setSetting("concurrent_tasks", "5");
    await setSetting("task_throttle_per_hour", "1");
    const task = await newTask("Hotfix");
    assert.deepEqual(await store.limitsBypassedBy(prisma, task.id, [task.id]), []);
    const earlier = await newTask("Earlier", { status: "completed" });
    await prisma.taskLog.create({ data: { taskId: earlier.id, content: "Starting task: Earlier", level: "system" } });
    assert.deepEqual(await store.limitsBypassedBy(prisma, task.id, [task.id]), ["the hourly start limit (1 started, 1 allowed)"]);
  });

  it("starts a scheduled task", async () => {
    const task = await newTask("Later", { scheduledFor: new Date(Date.now() + HOUR) });
    assert.deepEqual(await pickNormalTasks([], 5), []);
    assert.equal((await startNow(task.id)).scheduledFor, null);
    assert.deepEqual(await pickImmediateTasks(), [task.id]);
    assert.match((await logs(task.id))[0], /^Asked to start immediately, ahead of the queue\. Skipped: its schedule/);
  });

  it("starts a task in retry backoff", async () => {
    for (const status of ["paused", "throttled", "pending"]) {
      const task = await newTask(`Backoff ${status}`, { status, retryCount: 2, nextRetryAt: new Date(Date.now() + HOUR) });
      const started = await startNow(task.id);
      assert.deepEqual([started.status, started.nextRetryAt, started.retryCount], ["pending", null, 2]);
      assert.ok((await pickImmediateTasks()).includes(task.id));
      assert.match((await logs(task.id))[0], /its retry wait/);
    }
  });

  it("starts a backlog task", async () => {
    const task = await newTask("Someday", { isEnabled: false });
    assert.equal((await startNow(task.id)).isEnabled, true);
    assert.deepEqual(await pickImmediateTasks(), [task.id]);
    assert.match((await logs(task.id))[0], /Skipped: the backlog\./);
  });

  it("creates and marks one run of a recurring template, leaving the template alone", async () => {
    const template = await newTask("Weekly", { isRecurringTemplate: true, cronExpression: "0 9 * * 1" });
    const run = await startNow(template.id);
    assert.notEqual(run.id, template.id);
    assert.ok(run.startImmediatelyAt);
    assert.equal((await get(template.id)).startImmediatelyAt, null);
    assert.deepEqual(await pickImmediateTasks(), [run.id]);
  });

  it("picks up a failed run's work only when asked to continue", async () => {
    const [api, button] = [await newTask("A", { status: "failed" }), await newTask("B", { status: "failed" })];
    await actions.startTask(api.id, { immediate: true });
    await actions.startTask(button.id, { immediate: true, continueWork: true });
    assert.deepEqual([(await get(api.id)).retryCount, (await get(button.id)).retryCount], [0, 1]);
  });
});

describe("what it refuses", () => {
  it("an unfinished dependency, naming it", async () => {
    const first = await newTask("Add the column", { status: "running" });
    const task = await newTask("Use the column", { dependsOnTaskId: first.id });
    const message = await refused(task.id, "dependency_unfinished");
    assert.ok(message.includes("Add the column") && message.includes(first.id));

    await prisma.task.update({ where: { id: first.id }, data: { status: "completed" } });
    await startNow(task.id);
  });

  it("running, review-only and awaiting-approval tasks", async () => {
    await refused((await newTask("Running", { status: "running" })).id, "already_running");
    await refused((await newTask("Ticket", { reviewOnly: true, status: "completed" })).id, "review_only");
    await refused((await newTask("Gate", { status: "awaiting_approval" })).id, "awaiting_approval");
  });

  it("a task of an agent that is over its budget", async () => {
    const agent = await prisma.agent.create({ data: { name: "Fixer", goal: "Fix things", budgetWeekTokens: 100 } });
    const task = await newTask("Agent work", { agentId: agent.id });
    await startNow(task.id);
    await newTask("Spent", { agentId: agent.id, status: "completed", inputTokens: 500, outputTokens: 500 });
    await prisma.task.update({ where: { id: task.id }, data: { startImmediatelyAt: null } });
    assert.match(await refused(task.id, "budget_exceeded"), /^Fixer can't run a task/);
  });

  it("an unknown task", async () => {
    const res = await actions.startTask("nope", { immediate: true });
    assert.ok(!res.ok && res.status === 404);
  });

  it("the worker won't start a marked task whose dependency was reopened", async () => {
    const first = await newTask("First", { status: "completed" });
    const task = await newTask("Second", { dependsOnTaskId: first.id });
    await startNow(task.id);
    await prisma.task.update({ where: { id: first.id }, data: { status: "pending" } });
    assert.ok(!(await pickImmediateTasks()).includes(task.id));
  });
});

describe("one run only", () => {
  it("the claim uses it up, so a retry queues normally", async () => {
    const busy = await newTask("Busy", { status: "running" });
    const task = await newTask("Hotfix");
    await startNow(task.id);
    await store.claimTask(prisma, task.id, "w1");
    assert.equal((await get(task.id)).startImmediatelyAt, null);

    await prisma.task.update({ where: { id: task.id }, data: { status: "paused", nextRetryAt: null, retryCount: 1 } });
    assert.deepEqual(await pickImmediateTasks([busy.id]), []);
    assert.deepEqual(await pickNormalTasks([busy.id], 1), []);
    assert.deepEqual(await store.claimTask(prisma, task.id, "w1"), { claimed: true, immediate: false });
  });

  it("cancelling, editing the schedule and a normal start each clear it", async () => {
    const [a, b, c] = [await newTask("A"), await newTask("B"), await newTask("C")];
    for (const t of [a, b, c]) await startNow(t.id);
    await actions.killTask(a.id);
    const edit = await call("update_task", { id: b.id, scheduledFor: new Date(Date.now() + HOUR).toISOString() });
    assert.equal(edit.isError, false, edit.text);
    await actions.startTask(c.id);
    for (const t of [a, b, c]) assert.equal((await get(t.id)).startImmediatelyAt, null, t.title);
  });
});

describe("claiming once", () => {
  it("lets only one of two workers have it", async () => {
    const task = await newTask("Hotfix");
    await startNow(task.id);
    const claims = await Promise.all(["w1", "w2", "w3"].map((w) => store.claimTask(prisma, task.id, w)));
    assert.equal(claims.filter((c) => c.claimed).length, 1);
    assert.deepEqual(await pickImmediateTasks(), []);
  });

  it("a double click queues one run", async () => {
    const task = await newTask("Hotfix");
    const results = await Promise.all([1, 2].map(() => actions.startTask(task.id, { immediate: true })));
    assert.ok(results.every((r) => r.ok));
    await startNow(task.id);
    assert.equal((await logs(task.id)).length, 1);
    await store.claimTask(prisma, task.id, "w1");
    await refusedWhileRunning(task.id);
  });

  async function refusedWhileRunning(id: string) {
    const res = await actions.startTask(id, { immediate: true });
    assert.ok(!res.ok && res.code === "already_running");
    assert.equal((await get(id)).status, "running");
  }

  it("won't claim a finished or cancelled task", async () => {
    for (const status of ["running", "completed", "killed", "awaiting_approval"]) {
      const task = await newTask(status, { status });
      assert.deepEqual(await store.claimTask(prisma, task.id, "w1"), { claimed: false, immediate: false });
    }
  });
});

describe("normal queueing", () => {
  it("a plain start never marks the task", async () => {
    const task = await newTask("Backlog", { isEnabled: false, scheduledFor: new Date(Date.now() + HOUR) });
    const res = await actions.startTask(task.id);
    assert.ok(res.ok);
    const row = await get(task.id);
    assert.deepEqual([row.isEnabled, row.status, row.scheduledFor, row.startImmediatelyAt], [true, "pending", null, null]);
    assert.deepEqual(await logs(task.id), []);
    assert.deepEqual(await pickImmediateTasks(), []);
    assert.deepEqual(await pickNormalTasks([], 1), [task.id]);
  });

  it("a plain start still queues a task behind its dependency", async () => {
    const first = await newTask("First", { status: "running" });
    const task = await newTask("Second", { dependsOnTaskId: first.id });
    assert.ok((await actions.startTask(task.id)).ok);
    assert.deepEqual(await pickNormalTasks([], 5), []);
  });
});

describe("REST and MCP", () => {
  it("start_task takes an optional immediate flag", async () => {
    const [plain, now] = [await newTask("Plain"), await newTask("Now")];
    assert.equal((await call("start_task", { id: plain.id })).isError, false);
    assert.equal((await call("start_task", { id: now.id, immediate: true })).isError, false);
    assert.equal((await get(plain.id)).startImmediatelyAt, null);
    assert.ok((await get(now.id)).startImmediatelyAt);
  });

  it("start_task passes a refusal on", async () => {
    const first = await newTask("Add the column", { status: "pending" });
    const task = await newTask("Use it", { dependsOnTaskId: first.id });
    const res = await call("start_task", { id: task.id, immediate: true });
    assert.ok(res.isError && res.text.includes("Add the column"));
  });

  it("POST /api/v1/tasks/{id}/start works with no body, a flag, and refuses a bad flag", async () => {
    const { POST } = await import("../../app/api/v1/tasks/[id]/start/route");
    const { NextRequest } = await import("next/server");
    const { generateApiKey } = await import("../api-keys");
    const key = generateApiKey();
    await prisma.apiKey.create({ data: { name: "test", keyHash: key.keyHash, keyPrefix: key.keyPrefix } });
    const post = async (id: string, body?: string) =>
      POST(new NextRequest(`http://localhost/api/v1/tasks/${id}/start`, { method: "POST", body, headers: { authorization: `Bearer ${key.key}` } }), { params: Promise.resolve({ id }) });

    const task = await newTask("Api");
    assert.equal((await post(task.id)).status, 200);
    assert.equal((await get(task.id)).startImmediatelyAt, null);
    assert.equal((await post(task.id, JSON.stringify({ immediate: "yes" }))).status, 400);
    assert.equal((await post(task.id, JSON.stringify({ immediate: true }))).status, 200);
    assert.ok((await get(task.id)).startImmediatelyAt);
  });
});

describe("running on the same repository", () => {
  it("lists running tasks that share a repository, whatever form its URL takes", async () => {
    const same = await newTask("Same", { status: "running" }, "git@github.com:acme/web.git");
    await newTask("Other", { status: "running" }, "https://github.com/acme/api.git");
    await newTask("Queued");
    const task = await newTask("Hotfix");
    assert.deepEqual(await store.runningOnSameRepos(prisma, task.id), [{ id: same.id, title: "Same" }]);
    assert.deepEqual(await store.runningOnSameRepos(prisma, (await newTask("No repo", {}, null)).id), []);
    assert.equal(tasksSharingRepos({ id: "x", repos: [] }, [{ id: "y", repos: [] }]).length, 0);
  });
});

describe("wording", () => {
  const free: LimitSnapshot = { global: { limit: 2, running: 1 }, repos: [], hourly: { limit: 0, started: 9 }, queuedAhead: 0 };
  it("names each limit that would have held the run back", () => {
    assert.deepEqual(bypassedLimits(free), []);
    assert.equal(immediateStartMessage([]), "Started immediately. No limit was holding it back.");
    const all = bypassedLimits({ global: { limit: 1, running: 2 }, repos: [{ scope: "a", limit: 1, running: 1 }, { scope: "b", limit: 2, running: 1 }], hourly: { limit: 3, started: 3 }, queuedAhead: 2 });
    assert.equal(all.length, 4);
    assert.equal(immediateStartMessage(all.slice(0, 1)), "Started immediately. Limits bypassed: the global limit (2 running, 1 allowed).");
  });

  it("only reports waits that were still in force", () => {
    const now = new Date();
    assert.deepEqual(waitsCleared({ status: "pending", isEnabled: true, scheduledFor: new Date(now.getTime() - 1), nextRetryAt: null }, now), []);
  });

  it("only changes to how a task is queued end a pending immediate start", () => {
    assert.deepEqual(clearsImmediateStart({ title: "x" }), {});
    assert.deepEqual(clearsImmediateStart({ scheduledFor: null }), { startImmediatelyAt: null });
  });
});
