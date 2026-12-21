// Agents against a throwaway database: CRUD through the MCP tools, "wake now", the worker's cycle
// tick (triage → idle, or triage → one read-only planning task → tasks/proposals owned by the
// agent), the per-cycle cap, hard budgets (blocked + queued tasks parked), scheduled and event
// wakes, and deleting an agent.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";
import type { CycleDeps } from "../agents-store";

const tmp = createTempDatabase("ctm-agents-");

type Store = typeof import("../agents-store");
let store: Store;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

const API = "https://github.com/acme/api.git";
const WEB = "https://github.com/acme/web.git";

async function call(name: string, args: Record<string, unknown>) {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access: "write", ctx: {} },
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

/** Triage that always answers `work`, with a small cost. */
const triage = (work: boolean, cost = 0.001): CycleDeps["triage"] => async () => ({
  text: JSON.stringify({ work, reason: work ? "Goal not met, nothing queued." : "Everything is queued." }),
  model: "fast-model",
  inputTokens: 500,
  outputTokens: 20,
  cost,
});

function deps(p: Partial<CycleDeps> = {}): CycleDeps {
  return { triage: triage(true), resolveTier: async () => null, readActions: () => null, ...p };
}

async function newAgent(extra: Record<string, unknown> = {}) {
  const r = await store.createAgent({ name: "Docs keeper", goal: "Document every endpoint", repos: [API, WEB], ...extra });
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}

/** Finish a task as the worker would, with some usage. */
async function finishTask(id: string, status = "completed", estimatedCost = 0.2) {
  await prisma.task.update({ where: { id }, data: { status, inputTokens: 1000, outputTokens: 100, estimatedCost } });
}

before(async () => {
  store = await import("../agents-store");
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.agentCycle.deleteMany({});
  await prisma.taskProposal.deleteMany({});
  await prisma.taskLog.deleteMany({});
  await prisma.taskRepo.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.agent.deleteMany({});
  await prisma.team.deleteMany({});
  await prisma.setting.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("CRUD through MCP", () => {
  it("creates, lists, updates and deletes an agent", async () => {
    const created = await call("create_agent", { name: "Docs keeper", goal: "Document every endpoint", schedule: "0 9 * * 1-5", triggers: ["task_failed"], budgets: { perWeekUsd: 5 } });
    assert.equal(created.isError, false, created.text);
    const id = created.data.agent.id;
    assert.equal(created.data.agent.maxNewTasksPerCycle, 3);
    assert.equal(created.data.agent.budgets.perWeekUsd, 5);
    assert.ok(created.data.agent.nextWakeAt);

    const listed = await call("list_agents", {});
    assert.equal(listed.data.agents.length, 1);
    assert.deepEqual(listed.data.agents[0].spend.week, { usd: 0, tokens: 0 });

    const updated = await call("update_agent", { id, status: "paused", maxNewTasksPerCycle: 2 });
    assert.equal(updated.data.agent.status, "paused");
    assert.equal(updated.data.agent.maxNewTasksPerCycle, 2);
    assert.equal(updated.data.agent.nextWakeAt, null);

    assert.equal((await call("create_agent", { name: "x", goal: "y", schedule: "whenever" })).isError, true);
    assert.equal((await call("update_agent", { id, teamId: "nope" })).isError, true);
    assert.equal((await call("update_agent", { id, status: "blocked" })).isError, true);

    const deleted = await call("delete_agent", { id });
    assert.equal(deleted.data.deleted, true);
    assert.equal((await call("get_agent", { id })).isError, true);
  });
});

describe("wake and the cycle runner", () => {
  it("wake_agent queues one cycle and refuses a second while it's in flight", async () => {
    const a = await newAgent();
    const woke = await call("wake_agent", { id: a.id });
    assert.equal(woke.isError, false, woke.text);
    assert.equal(woke.data.cycle.status, "queued");
    assert.equal(woke.data.cycle.trigger, "manual");
    const again = await call("wake_agent", { id: a.id });
    assert.equal(again.isError, true);
    assert.match(again.text, /already in a cycle/);
  });

  it("triage that finds no work ends the cycle idle without starting a run", async () => {
    const a = await newAgent();
    await store.wakeAgent(a.id);
    const r = await store.runAgentCycleTick(new Date(), deps({ triage: triage(false) }));
    assert.equal(r.processed, 1);
    const [cycle] = await prisma.agentCycle.findMany({});
    assert.equal(cycle.status, "idle");
    assert.equal(cycle.triageResult, "no_work");
    assert.equal(cycle.triageCost, 0.001);
    assert.match(cycle.inputSummary, /## Goal\nDocument every endpoint/);
    assert.equal(await prisma.task.count({}), 0);
  });

  it("escalates to one read-only planning run, then turns its actions into agent-owned tasks and proposals", async () => {
    const team = await prisma.team.create({ data: { name: "Coder + reviewer" } });
    const a = await newAgent({ teamId: team.id, connectors: ["gmail"], budgets: { perCycleUsd: 1, perWeekUsd: 10 } });
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps({ resolveTier: async () => ({ model: "strong-model" }) }));

    const cycle = await prisma.agentCycle.findFirst({});
    assert.equal(cycle.status, "planning");
    assert.equal(cycle.tier, "strong");
    const plan = await prisma.task.findUnique({ where: { id: cycle.taskId }, include: { repos: true } });
    assert.equal(plan.outputType, "result");
    assert.equal(plan.agentId, a.id);
    assert.equal(plan.teamId, null, "the planning run is a single agent");
    assert.equal(plan.model, "strong-model");
    assert.deepEqual(JSON.parse(plan.labels), ["agent-cycle"]);
    assert.equal(plan.repos.length, 2);
    // Capped by the tightest headroom: $1 per cycle minus the triage call.
    assert.ok(Math.abs(plan.costBudget - 0.999) < 1e-9, String(plan.costBudget));

    // Still running: nothing to finalize yet.
    assert.equal((await store.runAgentCycleTick(new Date(), deps())).finalized, 0);

    await finishTask(plan.id, "completed", 0.3);
    const actions = JSON.stringify({
      summary: "Queued two endpoints, proposed a bigger change.",
      memory: "Started with /users.",
      metricCurrent: 12,
      tasks: [{ title: "Document /users", description: "Write docs for /users", repos: ["api"] }, { title: "Document /orders", dependsOnPrevious: true }],
      proposals: [{ title: "Split the docs", description: "One file per resource", rationale: "Easier reviews", repo: "web" }],
    });
    const r = await store.runAgentCycleTick(new Date(), deps({ readActions: () => actions }));
    assert.equal(r.finalized, 1);

    const done = await prisma.agentCycle.findUnique({ where: { id: cycle.id } });
    assert.equal(done.status, "completed", done.error ?? "");
    assert.ok(Math.abs(done.estimatedCost - 0.301) < 1e-9);
    const recorded = JSON.parse(done.actions);
    assert.deepEqual(recorded.filter((x: { type: string }) => x.type === "task").map((x: { title: string }) => x.title), ["Document /users", "Document /orders"]);
    assert.ok(recorded.some((x: { type: string }) => x.type === "proposal"));
    assert.equal((await prisma.task.findUnique({ where: { id: plan.id } })).reviewStatus, "done");

    const tasks = await prisma.task.findMany({ where: { agentId: a.id, id: { not: plan.id } }, include: { repos: true }, orderBy: { position: "asc" } });
    assert.equal(tasks.length, 2);
    assert.deepEqual(tasks[0].repos.map((x: { alias: string }) => x.alias), ["api"]);
    assert.equal(tasks[1].repos.length, 2);
    assert.equal(tasks[1].dependsOnTaskId, tasks[0].id);
    for (const t of tasks) {
      assert.equal(t.teamId, team.id);
      assert.deepEqual(JSON.parse(t.connectors), ["gmail"]);
      assert.deepEqual(JSON.parse(t.labels), ["agent"]);
      assert.ok(t.costBudget > 0 && t.costBudget <= 10, String(t.costBudget));
      assert.match(t.context, /created by the agent "Docs keeper"/);
    }
    const [proposal] = await prisma.taskProposal.findMany({ where: { agentId: a.id } });
    assert.equal(proposal.repoAlias, "web");
    const agent = await prisma.agent.findUnique({ where: { id: a.id } });
    assert.equal(agent.memory, "Started with /users.");
    assert.equal(agent.metricCurrent, 12);
  });

  it("never creates more than maxNewTasksPerCycle tasks and proposals together", async () => {
    const a = await newAgent({ maxNewTasksPerCycle: 1 });
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps());
    const cycle = await prisma.agentCycle.findFirst({});
    await finishTask(cycle.taskId);
    await store.runAgentCycleTick(new Date(), deps({ readActions: () => JSON.stringify({ tasks: [{ title: "a" }, { title: "b" }], proposals: [{ title: "p", description: "d" }] }) }));
    assert.equal(await prisma.task.count({ where: { agentId: a.id, id: { not: cycle.taskId } } }), 1);
    assert.equal(await prisma.taskProposal.count({}), 0);
  });

  it("skips triage when it's turned off and records a failed planning run", async () => {
    const a = await newAgent({ triageEnabled: false });
    await store.wakeAgent(a.id);
    let triaged = false;
    await store.runAgentCycleTick(new Date(), deps({ triage: async () => { triaged = true; return null; } }));
    assert.equal(triaged, false);
    const cycle = await prisma.agentCycle.findFirst({});
    await finishTask(cycle.taskId, "failed");
    await store.runAgentCycleTick(new Date(), deps());
    const done = await prisma.agentCycle.findUnique({ where: { id: cycle.id } });
    assert.equal(done.status, "failed");
    assert.match(done.error, /ended as failed/);
  });
});

describe("hard budgets", () => {
  it("blocks the agent once a budget is used up and parks its queued tasks", async () => {
    const a = await newAgent({ budgets: { perWeekUsd: 1 } });
    const spent = await prisma.task.create({ data: { title: "old", description: "old", agentId: a.id, status: "completed", estimatedCost: 1.5 } });
    const queued = await prisma.task.create({ data: { title: "next", description: "next", agentId: a.id, status: "pending" } });
    assert.ok(spent && queued);

    const woke = await call("wake_agent", { id: a.id });
    assert.equal(woke.isError, true);
    assert.match(woke.text, /Weekly budget reached/);
    const agent = await prisma.agent.findUnique({ where: { id: a.id } });
    assert.equal(agent.status, "blocked");
    assert.equal((await prisma.task.findUnique({ where: { id: queued.id } })).isEnabled, false);
    assert.equal((await prisma.agentCycle.findFirst({})).status, "blocked");

    // Raising the budget lets a manual wake resume it.
    await store.updateAgent(a.id, { budgets: { perWeekUsd: 5 } });
    const again = await store.wakeAgent(a.id);
    assert.ok(again.ok, JSON.stringify(again));
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).status, "active");
  });

  it("the tick blocks an agent whose open work overspent, and a planning run that overran creates nothing", async () => {
    const a = await newAgent({ budgets: { perCycleUsd: 0.1 } });
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps());
    const cycle = await prisma.agentCycle.findFirst({});
    await finishTask(cycle.taskId, "completed", 0.5);
    await store.runAgentCycleTick(new Date(), deps({ readActions: () => JSON.stringify({ tasks: [{ title: "a" }] }) }));
    const done = await prisma.agentCycle.findUnique({ where: { id: cycle.id } });
    assert.equal(done.status, "blocked");
    assert.match(done.error, /Per-cycle budget reached/);
    assert.equal(await prisma.task.count({ where: { agentId: a.id, id: { not: cycle.taskId } } }), 0);
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).status, "blocked");
  });
});

describe("scheduled and event wakes", () => {
  it("queues a cycle when the cron schedule is due, never for paused agents", async () => {
    const a = await newAgent({ schedule: "* * * * *" });
    const b = await newAgent({ name: "Paused", schedule: "* * * * *" });
    await store.updateAgent(b.id, { status: "paused" });
    const past = new Date(Date.now() - 5 * 60_000);
    await prisma.agent.updateMany({ data: { createdAt: past } });
    const now = new Date();
    const r = await store.runAgentCycleTick(now, deps({ triage: triage(false) }));
    assert.deepEqual(r.queued, ["Docs keeper"]);
    const cycles = await prisma.agentCycle.findMany({});
    assert.equal(cycles.length, 1);
    assert.equal(cycles[0].agentId, a.id);
    assert.equal(cycles[0].trigger, "schedule");
    // Just woke: not due again on the next tick.
    assert.deepEqual((await store.runAgentCycleTick(now, deps())).queued, []);
  });

  it("wakes on a subscribed event: one of its tasks failed", async () => {
    const a = await newAgent({ triggers: ["task_failed"] });
    const long = new Date(Date.now() - 60 * 60_000);
    await prisma.agent.update({ where: { id: a.id }, data: { createdAt: long, lastWokeAt: long } });
    await prisma.task.create({ data: { title: "Document /users", description: "x", agentId: a.id, status: "completed" } });
    assert.deepEqual((await store.runAgentCycleTick(new Date(), deps({ triage: triage(false) }))).queued, []);
    await prisma.task.create({ data: { title: "Document /orders", description: "x", agentId: a.id, status: "failed" } });
    const r = await store.runAgentCycleTick(new Date(), deps({ triage: triage(false) }));
    assert.deepEqual(r.queued, ["Docs keeper"]);
    const cycle = await prisma.agentCycle.findFirst({});
    assert.equal(cycle.trigger, "task_failed");
    assert.match(cycle.triggerDetail, /Document \/orders/);

    // Later touches of the same finished task (PR sync, a review) don't wake it again…
    const later = new Date(Date.now() + 10 * 60_000);
    await prisma.task.updateMany({ where: { agentId: a.id }, data: { ciStatus: "passing" } });
    assert.deepEqual((await store.runAgentCycleTick(later, deps({ triage: triage(false) }))).queued, []);
    // …but the task failing again after a retry does.
    const failed = await prisma.task.findFirst({ where: { title: "Document /orders" } });
    await prisma.task.update({ where: { id: failed.id }, data: { retryCount: 1 } });
    assert.deepEqual((await store.runAgentCycleTick(later, deps({ triage: triage(false) }))).queued, ["Docs keeper"]);
  });
});

describe("delete", () => {
  it("keeps the agent's tasks, just no longer owned", async () => {
    const a = await newAgent();
    const t = await prisma.task.create({ data: { title: "t", description: "t", agentId: a.id } });
    await store.wakeAgent(a.id);
    assert.ok((await store.deleteAgent(a.id)).ok);
    assert.equal((await prisma.task.findUnique({ where: { id: t.id } })).agentId, null);
    assert.equal(await prisma.agentCycle.count({}), 0);
  });
});
