// Agents against a throwaway database: CRUD through the MCP tools, "wake now", the worker's cycle
// tick (triage → idle, or triage → one read-only planning task → tasks/proposals owned by the
// agent), the per-cycle cap, hard budgets (blocked + queued tasks parked), scheduled and event
// wakes, deleting an agent, pause/resume/metric/cycle listing, the agentId task filter and the
// self-modification guard for calls from an agent's own runs (per-run MCP tokens).
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";
import type { CycleDeps } from "../agents-store";
import type { McpServerConfig as AgentMcpServer } from "../mcp-servers";

const tmp = createTempDatabase("ctm-agents-");

type Store = typeof import("../agents-store");
let store: Store;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

const API = "https://github.com/acme/api.git";
const WEB = "https://github.com/acme/web.git";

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

/** Triage that always answers `work`, with a small cost. */
const triage = (work: boolean, cost = 0.001): CycleDeps["triage"] => async () => ({
  text: JSON.stringify({ work, reason: work ? "Goal not met, nothing queued." : "Everything is queued." }),
  model: "fast-model",
  inputTokens: 500,
  outputTokens: 20,
  cost,
});

function deps(p: Partial<CycleDeps> = {}): CycleDeps {
  return { triage: triage(true), readActions: () => null, ...p };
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
  await prisma.runFlag.deleteMany({});
  await prisma.agentMemoryNote.deleteMany({});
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
    const created = await call("create_agent", { name: "Docs keeper", goal: "Document every endpoint", schedule: "0 9 * * 1-5", triggers: ["task_failed"], budgets: { perWeekTokens: 5000 } });
    assert.equal(created.isError, false, created.text);
    const id = created.data.agent.id;
    assert.equal(created.data.agent.maxNewTasksPerCycle, 3);
    assert.equal(created.data.agent.budgets.perWeekTokens, 5000);
    assert.equal((await call("create_agent", { name: "Spender", goal: "x", budgets: { perWeekUsd: 5 } })).isError, true, "agents have no money limits");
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

  it("the planning run is a smart task when the Smart Provider Picker is on", async () => {
    await prisma.setting.create({ data: { key: "smart_provider_picker", value: "true" } });
    const a = await newAgent();
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps());
    const cycle = await prisma.agentCycle.findFirst({});
    const plan = await prisma.task.findUnique({ where: { id: cycle.taskId } });
    assert.equal(plan.useSmartProvider, true);
    assert.equal(plan.aiProviderId, null);
    const { isProviderPinned } = await import("../smart-provider");
    assert.equal(isProviderPinned({ ...plan, aiProviderId: "p1" }), false);
  });

  it("escalates to one read-only planning run, then turns its actions into agent-owned tasks and proposals", async () => {
    const team = await prisma.team.create({ data: { name: "Coder + reviewer" } });
    const a = await newAgent({ teamId: team.id, budgets: { perCycleTokens: 10000, perWeekTokens: 100000 } });
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps());

    const cycle = await prisma.agentCycle.findFirst({});
    assert.equal(cycle.status, "planning");
    assert.equal(cycle.tier, "strong");
    const plan = await prisma.task.findUnique({ where: { id: cycle.taskId }, include: { repos: true } });
    assert.equal(plan.outputType, "result");
    assert.equal(plan.agentId, a.id);
    assert.equal(plan.teamId, null, "the planning run is a single agent");
    // The worker picks both when it runs; a stored provider would pin the run to it.
    assert.equal(plan.model, null);
    assert.equal(plan.aiProviderId, null);
    assert.equal(plan.useSmartProvider, false);
    assert.deepEqual(JSON.parse(plan.labels), ["agent-cycle"]);
    assert.equal(plan.repos.length, 2);
    // Capped by the tightest headroom: 10,000 tokens per cycle minus the triage call's 520. Never a cost cap.
    assert.equal(plan.tokenBudget, 9480);
    assert.equal(plan.costBudget, null);

    // Still running: nothing to finalize yet.
    assert.equal((await store.runAgentCycleTick(new Date(), deps())).finalized, 0);

    await finishTask(plan.id, "completed", 0.3);
    const actions = JSON.stringify({
      summary: "Queued two endpoints, proposed a bigger change.",
      memoryNotes: [{ text: "The web repo's docs build needs Node 20.", reason: "The first docs task failed on Node 18." }],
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
      assert.equal(t.connectors, null);
      assert.deepEqual(JSON.parse(t.labels), ["agent"]);
      assert.equal(t.costBudget, null);
      assert.ok(t.tokenBudget > 0 && t.tokenBudget <= 100000, String(t.tokenBudget));
      assert.match(t.context, /created by the agent "Docs keeper"/);
    }
    const [proposal] = await prisma.taskProposal.findMany({ where: { agentId: a.id } });
    assert.equal(proposal.repoAlias, "web");
    const agent = await prisma.agent.findUnique({ where: { id: a.id } });
    assert.equal(agent.metricCurrent, 12);
    // The note is saved without asking (requireMemoryApproval is off by default).
    assert.equal(agent.memoryCycle, 1);
    const [note] = await prisma.agentMemoryNote.findMany({ where: { agentId: a.id } });
    assert.equal(note.status, "active");
    assert.equal(note.cycleId, cycle.id);
    assert.ok(recorded.some((x: { type: string; detail?: string }) => x.type === "memory" && x.detail === "Saved a memory note: “The web repo's docs build needs Node 20.”"));
  });

  it("without repositories set, picks them from the saved ones", async () => {
    const { upsertSavedRepo } = await import("../repos");
    await upsertSavedRepo({ url: API, alias: "api" });
    await upsertSavedRepo({ url: WEB, alias: "web" });
    const a = await newAgent({ repos: [] });
    await store.wakeAgent(a.id);
    const pickApi: CycleDeps["triage"] = async () => ({ text: '{"work": true, "reason": "Go", "repos": ["api"]}', model: "m", inputTokens: 1, outputTokens: 1, cost: null });
    await store.runAgentCycleTick(new Date(), deps({ triage: pickApi }));
    const cycle = await prisma.agentCycle.findFirst({});
    assert.match(cycle.inputSummary, /## Available repositories[^\n]*\n(- .*\n)*- api: /);
    const plan = await prisma.task.findUnique({ where: { id: cycle.taskId }, include: { repos: true } });
    assert.deepEqual(plan.repos.map((r: { url: string }) => r.url), [API]);

    await finishTask(plan.id);
    const actions = JSON.stringify({
      tasks: [
        { title: "Fix web", description: "d", repos: ["Web"] },
        { title: "Lost", description: "d", repos: ["nope"] },
        { title: "Research", description: "d" },
      ],
    });
    await store.runAgentCycleTick(new Date(), deps({ readActions: () => actions }));
    const tasks = await prisma.task.findMany({ where: { agentId: a.id, id: { not: plan.id } }, include: { repos: true }, orderBy: { title: "asc" } });
    assert.deepEqual(tasks.map((t: { title: string; repos: { url: string }[] }) => [t.title, t.repos.map((r) => r.url)]), [["Fix web", [WEB]], ["Research", []]]);
    assert.match((await prisma.agentCycle.findUnique({ where: { id: cycle.id } })).actions, /Lost.*unknown repositories nope/);
  });

  it("accepts saved repository names and refuses unknown ones", async () => {
    const { upsertSavedRepo } = await import("../repos");
    await upsertSavedRepo({ url: API, alias: "api" });
    const a = await newAgent({ repos: ["api"] });
    assert.deepEqual(a.repos, [{ url: API, alias: "api" }]);
    const bad = await store.createAgent({ name: "x", goal: "y", repos: ["nope"] });
    assert.equal(bad.ok, false);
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

  it("with requireTaskApproval, planned tasks wait for approval and are created as planned", async () => {
    const { acceptProposal, bulkProposalAction } = await import("../task-suggestions-store");
    const { decideInboxItem } = await import("../inbox-store");
    const a = await newAgent({ requireTaskApproval: true, budgets: { perWeekTokens: 50000 } });
    assert.equal(a.requireTaskApproval, true);
    const plan = async () => {
      await store.wakeAgent(a.id);
      await store.runAgentCycleTick(new Date(), deps());
      const cycle = await prisma.agentCycle.findFirst({ where: { status: "planning" } });
      await finishTask(cycle.taskId);
      await store.runAgentCycleTick(new Date(), deps({ readActions: () => JSON.stringify({ tasks: [
        { title: "First", description: "Do one", context: "Extra detail" },
        { title: "Second", description: "Do two", repos: ["web"], dependsOnPrevious: true },
      ] }) }));
      return cycle.taskId as string;
    };
    const planning = await plan();
    assert.equal(await prisma.task.count({ where: { agentId: a.id, id: { not: planning } } }), 0, "nothing is created before approval");
    const [first, second] = await prisma.taskProposal.findMany({ where: { status: "pending" }, orderBy: { createdAt: "asc" } });

    const early = await acceptProposal(second.id, { start: true });
    assert.equal(!early.ok && early.status, 409);
    const viaInbox = await decideInboxItem({ id: `proposal:${first.id}`, decision: "approve" }, { userId: null });
    assert.ok(viaInbox.ok, JSON.stringify(viaInbox));
    const one = await prisma.task.findFirst({ where: { title: "First" }, include: { repos: true } });
    assert.equal(one.isEnabled, true);
    assert.equal(one.agentId, a.id);
    assert.deepEqual(one.repos.map((r: { alias: string }) => r.alias).sort(), ["api", "web"]);
    assert.match(one.context, /Extra detail/);
    assert.ok(one.tokenBudget > 0 && one.tokenBudget < 50000);
    assert.ok((await acceptProposal(second.id, { start: true })).ok);
    const two = await prisma.task.findFirst({ where: { title: "Second" }, include: { repos: true } });
    assert.equal(two.dependsOnTaskId, one.id);
    assert.deepEqual(two.repos.map((r: { alias: string }) => r.alias), ["web"]);

    // Bulk accept decides them in the planned order, whatever order the ids come in.
    await plan();
    const more = await prisma.taskProposal.findMany({ where: { status: "pending" }, orderBy: { createdAt: "desc" } });
    const bulk = await bulkProposalAction({ ids: more.map((p: { id: string }) => p.id), action: "accept" });
    assert.ok(bulk.ok && bulk.value.results.length === 2 && bulk.value.results.every((r) => r.ok), JSON.stringify(bulk));
  });

  it("an agent that must ask can't create tasks or accept proposals from its own runs", async () => {
    const a = await newAgent({ requireTaskApproval: true });
    const free = await newAgent({ name: "Free" });
    const run = (agentId: string) => prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId } });
    const ctx = { callerTaskId: (await run(a.id)).id };
    const p = await prisma.taskProposal.create({ data: { agentId: a.id, repoUrl: "", repoKey: "", repoAlias: "", title: "p", description: "d", rationale: "" } });
    for (const [tool, args] of [
      ["create_task", { description: "More", outputType: "result" }],
      ["give_agent_task", { id: free.id, description: "More" }],
      ["accept_task_proposal", { id: p.id }],
      ["dismiss_task_proposal", { id: p.id }],
      ["update_agent", { id: a.id, requireTaskApproval: false }],
    ] as const) {
      const r = await call(tool, args, ctx);
      assert.equal(r.isError, true, `${tool} must be refused`);
      assert.match(r.text, new RegExp(`${tool} refused`));
    }
    const ok = await call("create_task", { description: "More", outputType: "result" }, { callerTaskId: (await run(free.id)).id });
    assert.equal(ok.isError, false, ok.text);
  });

  it("an agent that must ask can create the exact follow-up the user approved, outside planning runs", async () => {
    const a = await newAgent({ requireTaskApproval: true });
    const args = { title: "Re-check", description: "Measure it again", outputType: "result" };
    const run = async (request: Record<string, unknown>, labels: string[] = []) => {
      const t = await prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId: a.id, labels: JSON.stringify(labels) } });
      await prisma.approvalRequest.create({ data: {
        taskId: t.id, agentId: a.id, action: "external_tool", phase: "during_run", title: "Use create_task", reason: "rule",
        payload: JSON.stringify({ server: "ai-task-manager", tool: "create_task", args }), status: "approved", consumedAt: new Date(), ...request,
      } });
      return { callerTaskId: t.id };
    };
    const ctx = await run({});
    const changed = await call("create_task", { ...args, description: "Something else" }, ctx);
    assert.match(changed.text, /create_task refused/);
    const ok = await call("create_task", args, ctx);
    assert.equal(ok.isError, false, ok.text);
    for (const c of [
      await run({ status: "pending", consumedAt: null }),
      await run({ status: "rejected", consumedAt: null }),
      await run({ consumedAt: new Date(Date.now() - 10 * 60_000) }),
      await run({}, ["agent-cycle"]),
    ]) assert.match((await call("create_task", args, c)).text, /create_task refused/);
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
    const a = await newAgent({ budgets: { perWeekTokens: 1000 } });
    const spent = await prisma.task.create({ data: { title: "old", description: "old", agentId: a.id, status: "completed", inputTokens: 1500, estimatedCost: 1.5 } });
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
    await store.updateAgent(a.id, { budgets: { perWeekTokens: 50000 } });
    const again = await store.wakeAgent(a.id);
    assert.ok(again.ok, JSON.stringify(again));
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).status, "active");
  });

  it("the tick blocks an agent whose open work overspent, and a planning run that overran creates nothing", async () => {
    const a = await newAgent({ budgets: { perCycleTokens: 1000 } }); // triage (520) + the run (1,100) overrun it
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps());
    const cycle = await prisma.agentCycle.findFirst({});
    await finishTask(cycle.taskId, "completed", 0.5);
    await store.runAgentCycleTick(new Date(), deps({ readActions: () => JSON.stringify({ tasks: [{ title: "a" }] }) }));
    const done = await prisma.agentCycle.findUnique({ where: { id: cycle.id } });
    assert.equal(done.status, "blocked");
    assert.match(done.error, /Per-cycle budget reached/);
    assert.match(done.summary, /^Not carried out: the 1 planned/);
    assert.equal(await prisma.task.count({ where: { agentId: a.id, id: { not: cycle.taskId } } }), 0);
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).status, "blocked");
  });
});

describe("Inbox updates", () => {
  type Updates = { items: { id: string; summary: string; href: string; title: string }[]; needsYou: number; unread: number };
  const updates = async (): Promise<Updates> => (await call("list_inbox", { type: "update" })).data;

  /** One whole cycle: wake, plan, and finalize with what the planning run wrote (null = it failed). */
  async function runCycle(agentId: string, actions: Record<string, unknown> | null) {
    const woke = await store.wakeAgent(agentId);
    assert.ok(woke.ok, JSON.stringify(woke));
    await store.processQueuedCycle(woke.value.id, deps());
    const { taskId } = await prisma.agentCycle.findUnique({ where: { id: woke.value.id } });
    await finishTask(taskId, actions ? "completed" : "failed");
    await store.finalizeCycle(woke.value.id, deps({ readActions: () => (actions ? JSON.stringify(actions) : null) }));
    return prisma.agentCycle.findUnique({ where: { id: woke.value.id } });
  }

  it("a cycle with an update creates one item, and its full summary is kept as it was", async () => {
    const a = await newAgent();
    const summary = "Read every endpoint. ".repeat(30).trim();
    const cycle = await runCycle(a.id, { summary, update: "31 of 40 endpoints are documented now." });
    assert.deepEqual([cycle.summary, cycle.updateKind], [summary, "report"]);
    const { items } = await updates();
    assert.deepEqual(items.map((i) => [i.id, i.summary, i.href]), [[`agent_update:${cycle.id}`, "31 of 40 endpoints are documented now.", `/agents/${a.id}#cycle-${cycle.id}`]]);
    const listed = await call("list_agent_cycles", { id: a.id });
    assert.equal(listed.data.cycles[0].update, "31 of 40 endpoints are documented now.");
  });

  it("a cycle without one, an idle one and one repeating the last update create none", async () => {
    const a = await newAgent();
    await runCycle(a.id, { summary: "Routine checks, all fine." });
    assert.equal((await updates()).items.length, 0);
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps({ triage: triage(false) }));
    assert.equal((await updates()).items.length, 0);

    const first = await runCycle(a.id, { summary: "s", update: "The metric is at 40." });
    const repeat = await runCycle(a.id, { summary: "s", update: "The metric is at 40" });
    assert.equal(repeat.update, null);
    assert.deepEqual((await updates()).items.map((i) => i.id), [`agent_update:${first.id}`]);
  });

  it("a newer update replaces the older one, per agent, and dismissing it doesn't bring that back", async () => {
    const a = await newAgent();
    const b = await newAgent({ name: "Growth" });
    await runCycle(a.id, { summary: "s", update: "First." });
    const newer = await runCycle(a.id, { summary: "s", update: "Second." });
    const other = await runCycle(b.id, { summary: "s", update: "Another agent's." });
    assert.deepEqual((await updates()).items.map((i) => i.id).sort(), [`agent_update:${newer.id}`, `agent_update:${other.id}`].sort());
    const done = await call("decide_inbox_item", { id: `agent_update:${newer.id}`, decision: "reject" });
    assert.equal(done.isError, false, done.text);
    assert.deepEqual((await updates()).items.map((i) => i.id), [`agent_update:${other.id}`]);
  });

  it("the prompt for the next cycle shows the last update", async () => {
    const a = await newAgent();
    await runCycle(a.id, { summary: "s", update: "31 of 40 endpoints are documented." });
    const next = await runCycle(a.id, { summary: "s" });
    assert.match(next.inputSummary, /31 of 40 endpoints are documented\./);
  });

  it("a failure is reported once while it lasts, and taken down by the next completed cycle", async () => {
    const a = await newAgent();
    const first = await runCycle(a.id, null);
    assert.equal(first.status, "failed");
    const again = await runCycle(a.id, null);
    assert.equal(again.status, "failed");
    const { items, needsYou } = await updates();
    assert.deepEqual(items.map((i) => [i.id, i.title]), [[`agent_update:${first.id}`, "Docs keeper ran into a problem"]]);
    assert.equal(needsYou, 0);

    // Dismissed: the same problem going on doesn't come back.
    await call("decide_inbox_item", { id: items[0].id, decision: "reject" });
    await runCycle(a.id, null);
    assert.equal((await updates()).items.length, 0);

    // It works again, then fails again: that's a new problem, until the next good cycle.
    await runCycle(a.id, { summary: "Fine." });
    const later = await runCycle(a.id, null);
    assert.deepEqual((await updates()).items.map((i) => i.id), [`agent_update:${later.id}`]);
    await runCycle(a.id, { summary: "Fine." });
    assert.equal((await updates()).items.length, 0);
  });

  it("a failure the Inbox already shows as a flagged run gets no second item", async () => {
    const a = await newAgent();
    const woke = await store.wakeAgent(a.id);
    assert.ok(woke.ok);
    await store.processQueuedCycle(woke.value.id, deps());
    const { taskId } = await prisma.agentCycle.findUnique({ where: { id: woke.value.id } });
    await prisma.runFlag.create({ data: { taskId, level: "urgent", reason: "The site is down.", key: "site-down", status: "open" } });
    // The run finished with its flag, but wrote no actions, so the cycle counts as failed.
    await finishTask(taskId, "completed");
    await store.finalizeCycle(woke.value.id, deps());
    assert.equal((await prisma.agentCycle.findUnique({ where: { id: woke.value.id } })).status, "failed");
    assert.equal((await updates()).items.length, 0);
  });

  it("a used-up budget is reported once, shows in the cycle history, and goes once the agent works again", async () => {
    const a = await newAgent({ budgets: { perWeekTokens: 1000 } });
    await prisma.task.create({ data: { title: "old", description: "old", agentId: a.id, status: "completed", inputTokens: 1500 } });
    await store.runAgentCycleTick(new Date(), deps());
    await store.runAgentCycleTick(new Date(), deps());
    assert.equal((await store.wakeAgent(a.id)).ok, false);
    const { items } = await updates();
    assert.equal(items.length, 1);
    assert.equal(items[0].title, "Docs keeper is blocked");
    assert.match(items[0].summary, /^Stopped working\. Weekly budget reached/);
    const cycle = await prisma.agentCycle.findUnique({ where: { id: items[0].id.split(":")[1] } });
    assert.deepEqual([cycle.status, cycle.trigger], ["blocked", "budget"]);

    await store.updateAgent(a.id, { budgets: { perWeekTokens: 50000 }, status: "active" });
    assert.equal((await updates()).items.length, 0);
  });
});

describe("budgets and cache reads", () => {
  it("a planning run whose cache reads exceed the cycle budget still gets its tasks created", async () => {
    const a = await newAgent({ budgets: { perCycleTokens: 300000 } });
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps());
    const cycle = await prisma.agentCycle.findFirst({});
    await prisma.task.update({ where: { id: cycle.taskId }, data: { status: "completed", inputTokens: 3184, outputTokens: 9457, cacheReadTokens: 391529, cacheCreationTokens: 98965 } });
    await store.runAgentCycleTick(new Date(), deps({ readActions: () => JSON.stringify({ tasks: [{ title: "a", description: "do a" }] }) }));
    assert.equal((await prisma.agentCycle.findUnique({ where: { id: cycle.id } })).status, "completed");
    assert.equal(await prisma.task.count({ where: { agentId: a.id, id: { not: cycle.taskId } } }), 1);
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

describe("memory", () => {
  /** Run one full cycle whose planning run writes `actions`. */
  async function runCycle(agentId: string, actions: Record<string, unknown>) {
    const woke = await store.wakeAgent(agentId);
    assert.ok(woke.ok, JSON.stringify(woke));
    await store.runAgentCycleTick(new Date(), deps());
    const cycle = await prisma.agentCycle.findFirst({ where: { agentId, status: "planning" } });
    await finishTask(cycle.taskId, "completed", 0.01);
    await store.runAgentCycleTick(new Date(), deps({ readActions: () => JSON.stringify(actions) }));
    return prisma.agentCycle.findUnique({ where: { id: cycle.id } });
  }

  it("pinned facts via update_agent_memory, proposals via propose_memory_note, approval on the Memory tab, and the cap", async () => {
    const a = await newAgent({ requireMemoryApproval: true });
    const pinned = await call("update_agent_memory", { id: a.id, addPinned: ["Use the Stripe connector for payments."] });
    assert.equal(pinned.isError, false, pinned.text);
    assert.equal(pinned.data.memory.pinned.length, 1);

    const proposed = await call("propose_memory_note", { id: a.id, text: "Staging deploys need the VPN.", reason: "Two runs timed out." });
    assert.equal(proposed.isError, false, proposed.text);
    assert.equal(proposed.data.note.status, "pending");
    assert.equal(proposed.data.outcome, "proposed");
    assert.equal((await call("propose_memory_note", { id: a.id, text: "staging deploys need the VPN" })).isError, true, "duplicate refused");

    const { listInbox, decideInboxItem } = await import("../inbox-store");
    const inbox = await listInbox();
    assert.ok(inbox.ok);
    assert.equal(inbox.ok && inbox.value.items.some((i) => i.kind === "memory_note"), false, "it waits on the Memory tab, not in the Inbox");
    const item = { id: `memory_note:${proposed.data.note.id}` };
    const details = await call("get_agent", { id: a.id });
    assert.deepEqual([details.data.memory.pending, details.data.waiting], [1, { total: 1, approvals: 0, memoryNotes: 1, other: 0 }]);

    const decided = await decideInboxItem({ id: item.id, decision: "approve" });
    assert.ok(decided.ok, JSON.stringify(decided));
    const mem = await call("get_agent_memory", { id: a.id });
    assert.equal(mem.data.notes.length, 1);
    assert.equal(mem.data.pending.length, 0);
    assert.match(mem.data.block, /Use the Stripe connector/);
    assert.match(mem.data.block, /Staging deploys need the VPN/);

    // Hard cap: a note that doesn't fit can't be approved, and the cap can't drop below usage.
    await call("update_agent_memory", { id: a.id, capTokens: 100 });
    const big = await call("propose_memory_note", { id: a.id, text: "z".repeat(380) });
    assert.equal(big.isError, false, big.text);
    const refused = await call("update_agent_memory", { id: a.id, approve: [big.data.note.id] });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /memory cap/);
    assert.equal((await store.updateAgent(a.id, { memoryCapTokens: 5 })).ok, false, "below the minimum");
    await prisma.agentMemoryNote.create({ data: { agentId: a.id, kind: "learned", status: "active", text: "y".repeat(400) } });
    const lowered = await store.updateAgent(a.id, { memoryCapTokens: 100 });
    assert.equal(!lowered.ok && lowered.code, "memory_full", "can't drop below what's stored");
    await prisma.agentMemoryNote.deleteMany({ where: { agentId: a.id, text: "y".repeat(400) } });

    // Discarding it by its item id drops it.
    const discarded = await decideInboxItem({ id: `memory_note:${big.data.note.id}`, decision: "reject" });
    assert.ok(discarded.ok, JSON.stringify(discarded));
    assert.equal(await prisma.agentMemoryNote.count({ where: { status: "pending" } }), 0);
  });

  const details = (cycle: { actions: string }) => (JSON.parse(cycle.actions) as { type: string; detail?: string }[]).filter((x) => x.type === "memory" || x.type === "warning").map((x) => x.detail ?? "");
  const learnedNotes = (agentId: string) => prisma.agentMemoryNote.findMany({ where: { agentId, kind: "learned" }, orderBy: { createdAt: "asc" } });
  const activeNote = (agentId: string, text: string, extra: Record<string, unknown> = {}) =>
    prisma.agentMemoryNote.create({ data: { agentId, kind: "learned", status: "active", text, lastUsedAt: new Date(), ...extra } });

  it("a cycle saves and corrects its notes itself, and the next cycle starts with them", async () => {
    const a = await newAgent({ triageEnabled: false });
    assert.equal(a.requireMemoryApproval, false, "off by default");
    // Unused for longer than the expiry, but the cycle corrects it: it must be updated, not forgotten.
    const old = await activeNote(a.id, "The docs build needs Node 18.", { lastUsedAt: new Date(Date.now() - 90 * 86_400_000) });
    const c1 = await runCycle(a.id, { memoryNotes: [
      { id: `[${old.id}]`, text: "The docs build needs Node 22.", reason: "It was upgraded." },
      { text: "Staging deploys need the VPN.", reason: "Two runs timed out." },
    ] });
    assert.deepEqual(details(c1), ["Updated a memory note: “The docs build needs Node 22.”", "Saved a memory note: “Staging deploys need the VPN.”"]);
    const notes = await learnedNotes(a.id);
    assert.deepEqual(notes.map((n: { id: string; status: string; text: string }) => [n.id === old.id, n.status, n.text]), [
      [true, "active", "The docs build needs Node 22."],
      [false, "active", "Staging deploys need the VPN."],
    ]);
    const plan = await prisma.task.findUnique({ where: { id: c1.taskId } });
    assert.match(plan.description, /"id"/, "the planning run is told how to correct a note");

    const c2 = await runCycle(a.id, { summary: "two" });
    assert.match(c2.inputSummary, /Node 22/);
    assert.match(c2.inputSummary, /Staging deploys need the VPN/);
    assert.doesNotMatch(c2.inputSummary, /Node 18/);
  });

  it("a cycle's note that doesn't fit, repeats one or names a note it may not change is refused with the reason, and nothing is lost", async () => {
    const a = await newAgent({ triageEnabled: false, memoryCapTokens: 100 });
    const b = await newAgent({ name: "Other" });
    const pin = await call("update_agent_memory", { id: a.id, addPinned: ["Always write in British English."] });
    const pinnedId = pin.data.memory.pinned[0].id;
    const mine = await activeNote(a.id, "m".repeat(320));
    const theirs = await activeNote(b.id, "Theirs.");
    const before = await prisma.agentMemoryNote.findMany({ orderBy: { id: "asc" }, select: { id: true, text: true, status: true, kind: true } });

    const full = await runCycle(a.id, { memoryNotes: [{ text: "n".repeat(120) }, { id: mine.id, text: "k".repeat(480) }, { text: "m".repeat(320) }] });
    assert.equal(full.status, "completed");
    const [save, update, dup] = details(full);
    assert.match(save, /^Memory note not saved: .*over the 100-token memory cap/);
    assert.match(update, /^Memory note not updated: .*over the 100-token memory cap/);
    assert.match(dup, /^Memory note not saved: .*already has this note/);

    const others = details(await runCycle(a.id, { memoryNotes: [{ id: pinnedId, text: "Write in US English." }, { id: theirs.id, text: "Mine now." }] }));
    assert.match(others[0], /pinned fact\. Only the user/);
    assert.match(others[1], /no memory note with id/);
    assert.deepEqual(await prisma.agentMemoryNote.findMany({ orderBy: { id: "asc" }, select: { id: true, text: true, status: true, kind: true } }), before);
  });

  it("with requireMemoryApproval, a cycle's notes and corrections wait and the old text stays", async () => {
    const a = await newAgent({ triageEnabled: false, requireMemoryApproval: true });
    const old = await activeNote(a.id, "The docs build needs Node 18.");
    const c = await runCycle(a.id, { memoryNotes: [{ text: "Staging deploys need the VPN." }, { id: old.id, text: "The docs build needs Node 22." }] });
    assert.ok(details(c).every((d) => /waiting for approval/.test(d)), details(c).join("; "));
    assert.deepEqual((await learnedNotes(a.id)).map((n: { status: string; text: string }) => [n.status, n.text]), [
      ["active", "The docs build needs Node 18."],
      ["pending", "Staging deploys need the VPN."],
      ["pending", "The docs build needs Node 22."],
    ]);
    const viaTool = await call("propose_memory_note", { id: a.id, text: "Node 22 now.", noteId: old.id });
    assert.equal(viaTool.isError, true);
    assert.match(viaTool.text, /need the user's approval/);
  });

  it("notes already waiting stay waiting when approval is off, and the user can still approve them", async () => {
    const a = await newAgent({ triageEnabled: false, requireMemoryApproval: true });
    const waiting = (await call("propose_memory_note", { id: a.id, text: "Staging deploys need the VPN." })).data.note;
    assert.equal((await call("update_agent", { id: a.id, requireMemoryApproval: false })).data.agent.requireMemoryApproval, false);
    const c = await runCycle(a.id, { memoryNotes: [{ id: waiting.id, text: "No VPN needed." }, { text: "CI needs a rebase first." }] });
    assert.match(details(c)[0], /still waiting for the user's approval/);
    assert.deepEqual((await learnedNotes(a.id)).map((n: { status: string; text: string }) => [n.status, n.text]), [["pending", "Staging deploys need the VPN."], ["active", "CI needs a rebase first."]]);
    assert.doesNotMatch((await runCycle(a.id, {})).inputSummary, /Staging deploys/);
    const approved = await call("update_agent_memory", { id: a.id, approve: [waiting.id] });
    assert.equal(approved.data.memory.notes.length, 2, approved.text);
  });

  it("propose_memory_note from a run saves and corrects its own agent's notes, recorded on the cycle; another agent's wait", async () => {
    const a = await newAgent({ triageEnabled: false });
    const b = await newAgent({ name: "Other" });
    const theirs = await activeNote(b.id, "Theirs.");
    await store.wakeAgent(a.id);
    await store.runAgentCycleTick(new Date(), deps());
    const cycle = await prisma.agentCycle.findFirst({ where: { agentId: a.id } });
    const ctx = { callerTaskId: cycle.taskId };

    const saved = await call("propose_memory_note", { id: a.id, text: "Staging deploys need the VPN." }, ctx);
    assert.equal(saved.isError, false, saved.text);
    assert.deepEqual([saved.data.outcome, saved.data.note.status], ["saved", "active"]);
    const updated = await call("propose_memory_note", { id: a.id, noteId: saved.data.note.id, text: "Staging deploys need the VPN and a token." }, ctx);
    assert.deepEqual([updated.data.outcome, updated.data.note.id], ["updated", saved.data.note.id], updated.text);

    // Another agent's memory isn't this run's to write, even with approval off there.
    assert.equal((await call("propose_memory_note", { id: b.id, noteId: theirs.id, text: "Mine now." }, ctx)).isError, true);
    assert.equal((await call("propose_memory_note", { id: a.id, noteId: theirs.id, text: "Mine now." }, ctx)).isError, true);
    assert.equal((await call("propose_memory_note", { id: b.id, text: "A tip." }, ctx)).data.outcome, "proposed");
    assert.equal((await prisma.agentMemoryNote.findUnique({ where: { id: theirs.id } })).text, "Theirs.");

    await finishTask(cycle.taskId);
    await store.runAgentCycleTick(new Date(), deps({ readActions: () => JSON.stringify({ summary: "done" }) }));
    const done = await prisma.agentCycle.findUnique({ where: { id: cycle.id } });
    assert.equal(done.status, "completed", done.error ?? "");
    assert.deepEqual(details(done), ["Saved a memory note: “Staging deploys need the VPN.”", "Updated a memory note: “Staging deploys need the VPN and a token.”"]);
  });

  it("two saves at once can't both take the last of the cap", async () => {
    const a = await newAgent({ memoryCapTokens: 100 });
    const r = await Promise.all(["a", "b"].map((c) => call("propose_memory_note", { id: a.id, text: c.repeat(300) })));
    assert.deepEqual(r.map((x) => x.isError).sort(), [false, true]);
    assert.match(r.find((x) => x.isError)!.text, /over the 100-token memory cap/);
    assert.equal((await learnedNotes(a.id)).length, 1);
  });

  it("requireMemoryApproval is returned by create, get and list, and must be a boolean", async () => {
    const made = await call("create_agent", { name: "Careful", goal: "g", requireMemoryApproval: true });
    assert.equal(made.isError, false, made.text);
    const id = made.data.agent.id;
    assert.equal(made.data.agent.requireMemoryApproval, true);
    assert.equal((await call("get_agent", { id })).data.requireMemoryApproval, true);
    assert.equal((await call("list_agents", {})).data.agents.find((x: { id: string }) => x.id === id).requireMemoryApproval, true);
    assert.equal((await call("update_agent", { id, requireMemoryApproval: "no" })).isError, true);
  });

  it("injects the memory block at cycle start, marks cited notes used and forgets notes unused for expiryDays days", async () => {
    const a = await newAgent({ triageEnabled: false, memoryExpiryDays: 30 });
    await call("update_agent_memory", { id: a.id, addPinned: ["Brand colours are navy and gold."] });
    const day = 86_400_000;
    const keep = await prisma.agentMemoryNote.create({ data: { agentId: a.id, kind: "learned", status: "active", text: "Keep me: CI needs a rebase first.", lastUsedCycle: 0, lastUsedAt: new Date(Date.now() - 40 * day) } });
    const drop = await prisma.agentMemoryNote.create({ data: { agentId: a.id, kind: "learned", status: "active", text: "Drop me: an old detail.", lastUsedCycle: 0, lastUsedAt: new Date(Date.now() - 31 * day) } });
    // A lesson from monthly work: many cycles may pass, but it's only 20 days old — it stays.
    const monthly = await prisma.agentMemoryNote.create({ data: { agentId: a.id, kind: "learned", status: "active", text: "Monthly: the report closes on the 1st.", lastUsedCycle: 0, lastUsedAt: new Date(Date.now() - 20 * day) } });

    const c1 = await runCycle(a.id, { summary: "one", usedNotes: [keep.id] });
    assert.equal(c1.status, "completed", c1.error ?? "");
    assert.match(c1.inputSummary, /Brand colours are navy and gold/);
    assert.match(c1.inputSummary, new RegExp(`\\[${keep.id}\\] Keep me`));
    const kept = await prisma.agentMemoryNote.findUnique({ where: { id: keep.id } });
    assert.equal(kept.lastUsedCycle, 1);
    assert.ok(Date.now() - new Date(kept.lastUsedAt).getTime() < 60_000, "citing a note restarts its clock");
    assert.equal(await prisma.agentMemoryNote.findUnique({ where: { id: drop.id } }), null, "unused for 31 days → forgotten");
    assert.ok(JSON.parse(c1.actions).some((x: { detail?: string }) => /Forgot 1 note unused for 30 days/.test(x.detail ?? "")));

    for (const n of [2, 3, 4]) assert.equal((await runCycle(a.id, { summary: `cycle ${n}` })).status, "completed");
    assert.ok(await prisma.agentMemoryNote.findUnique({ where: { id: monthly.id } }), "cycles alone don't expire a note");
    // Pinned facts never expire.
    assert.equal(await prisma.agentMemoryNote.count({ where: { agentId: a.id, kind: "pinned" } }), 1);
    const mem = await call("get_agent_memory", { id: a.id });
    assert.equal(mem.data.expiryDays, 30);
    assert.equal(mem.data.notes.find((n: { id: string }) => n.id === monthly.id).expiresInDays, 10);
    // The old cycle-based field is still accepted (no schedule → one day per cycle).
    const legacy = await call("update_agent_memory", { id: a.id, expiryCycles: 45 });
    assert.equal(legacy.isError, false, legacy.text);
    assert.equal(legacy.data.memory.expiryDays, 45);
  });
});

describe("pause, resume, metric and cycles through MCP", () => {
  it("pause_agent stops wakes and resume_agent makes it active again", async () => {
    const a = await newAgent({ schedule: "0 9 * * *" });
    const paused = await call("pause_agent", { id: a.id, reason: "Holiday" });
    assert.equal(paused.isError, false, paused.text);
    assert.equal(paused.data.agent.status, "paused");
    assert.equal(paused.data.agent.statusReason, "Holiday");
    assert.equal(paused.data.agent.nextWakeAt, null);
    // Pausing again is harmless.
    assert.equal((await call("pause_agent", { id: a.id })).data.agent.status, "paused");

    const resumed = await call("resume_agent", { id: a.id });
    assert.equal(resumed.isError, false, resumed.text);
    assert.equal(resumed.data.agent.status, "active");
    assert.equal(resumed.data.agent.statusReason, null);
    assert.ok(resumed.data.agent.nextWakeAt);

    assert.equal((await call("pause_agent", { id: "nope" })).isError, true);
    assert.match((await call("resume_agent", { id: "nope" })).text, /list_agents/);
  });

  it("resume_agent only clears Blocked once the budget allows it", async () => {
    const a = await newAgent({ budgets: { perWeekTokens: 500 } });
    await prisma.task.create({ data: { title: "spent", description: "x", status: "completed", agentId: a.id, inputTokens: 600, estimatedCost: 0.6 } });
    await store.blockAgent(a.id, "Weekly budget used up.");

    const refused = await call("resume_agent", { id: a.id });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /stays blocked/);
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).status, "blocked");

    await call("update_agent", { id: a.id, budgets: { perWeekTokens: 5000 } });
    const resumed = await call("resume_agent", { id: a.id });
    assert.equal(resumed.isError, false, resumed.text);
    assert.equal(resumed.data.agent.status, "active");

    await prisma.agent.update({ where: { id: a.id }, data: { status: "completed" } });
    assert.match((await call("resume_agent", { id: a.id })).text, /reached its goal/);
  });

  it("set_agent_metric records the value and note", async () => {
    const a = await newAgent({ successMetric: "Documented endpoints", metricTarget: 40 });
    const set = await call("set_agent_metric", { id: a.id, value: 12, note: "Counted from openapi.yaml" });
    assert.equal(set.isError, false, set.text);
    assert.equal(set.data.agent.metricCurrent, 12);
    assert.equal(set.data.agent.metricNote, "Counted from openapi.yaml");
    assert.ok(set.data.agent.metricUpdatedAt);
    const row = await prisma.agent.findUnique({ where: { id: a.id } });
    assert.equal(row.metricCurrent, 12);
    assert.equal(row.metricNote, "Counted from openapi.yaml");

    const cleared = await call("set_agent_metric", { id: a.id, value: null });
    assert.equal(cleared.data.agent.metricCurrent, null);
    assert.equal(cleared.data.agent.metricNote, null);
    assert.equal((await call("set_agent_metric", { id: a.id, value: "lots" })).isError, true);
    assert.equal((await call("set_agent_metric", { id: a.id })).isError, true, "value is required");
  });

  it("list_agent_cycles pages cycles with the cost of each", async () => {
    const a = await newAgent();
    const t0 = Date.now() - 10 * 60_000;
    for (let i = 0; i < 3; i++) {
      await prisma.agentCycle.create({
        data: { agentId: a.id, trigger: "manual", status: "completed", estimatedCost: 0.1 * (i + 1), triageResult: "work", triageCost: 0.01, inputTokens: 100, outputTokens: 10, createdAt: new Date(t0 + i * 60_000), finishedAt: new Date(t0 + i * 60_000 + 1000) },
      });
    }
    const p1 = await call("list_agent_cycles", { id: a.id, limit: 2 });
    assert.equal(p1.isError, false, p1.text);
    assert.equal(p1.data.total, 3);
    assert.equal(p1.data.cycles.length, 2);
    assert.equal(p1.data.nextOffset, 2);
    assert.ok(Math.abs(p1.data.totalCostUsd - 0.6) < 1e-9);
    assert.ok(Math.abs(p1.data.cycles[0].costUsd - 0.3) < 1e-9, "newest first");
    assert.equal(p1.data.cycles[0].triageCostUsd, 0.01);
    assert.equal(p1.data.cycles[0].tokens, 110);
    assert.equal(p1.data.cycles[0].inputSummary, undefined, "compact rows");

    const p2 = await call("list_agent_cycles", { id: a.id, limit: 2, offset: 2 });
    assert.equal(p2.data.cycles.length, 1);
    assert.equal(p2.data.nextOffset, null);
    assert.equal((await call("list_agent_cycles", { id: a.id, status: "failed" })).data.total, 0);
    assert.equal((await call("list_agent_cycles", { id: "nope" })).isError, true);
  });
});

describe("tasks owned by an agent", () => {
  it("create_task takes an agentId (validated) and list_tasks filters by it", async () => {
    const a = await newAgent();
    const made = await call("create_task", { description: "Write the docs page", outputType: "result", agentId: a.id });
    assert.equal(made.isError, false, made.text);
    assert.equal(made.data.task.agentId, a.id);
    await call("create_task", { description: "Unrelated", outputType: "result" });

    const missing = await call("create_task", { description: "x", outputType: "result", agentId: "nope" });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /No agent found/);

    const listed = await call("list_tasks", { agentId: a.id });
    assert.equal(listed.data.total, 1);
    assert.equal(listed.data.tasks[0].id, made.data.task.id);
    assert.equal((await call("list_tasks", {})).data.total, 2);
  });
});

describe("one-off tasks", () => {
  const taskOf = (id: string) => prisma.task.findUnique({ where: { id }, include: { repos: true } });

  it("starts a task with the agent's instructions, memory and repositories, without a cycle", async () => {
    const a = await newAgent({ instructions: "Write in British English.", budgets: { perWeekTokens: 5000 } });
    await prisma.agentMemoryNote.create({ data: { agentId: a.id, kind: "pinned", status: "active", text: "Docs live in docs/api.md" } });
    await store.pauseAgent(a.id);
    const r = await call("give_agent_task", { id: a.id, description: "Tidy the changelog", context: "Before Friday" });
    assert.equal(r.isError, false, r.text);
    const t = await taskOf(r.data.task.id);
    assert.equal(t.agentId, a.id);
    assert.equal(t.isEnabled, true);
    assert.equal(t.status, "pending");
    assert.equal(t.description, "Tidy the changelog");
    assert.match(t.context, /British English[\s\S]*docs\/api\.md[\s\S]*Before Friday/);
    assert.equal(t.tokenBudget, 5000);
    assert.equal(t.repos.length, 2);
    assert.equal(await prisma.agentCycle.count(), 0);
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).status, "paused");
  });

  it("uses the repositories named, within the agent's own", async () => {
    const a = await newAgent();
    const named = await call("give_agent_task", { id: a.id, description: "Fix the login page in web" });
    assert.deepEqual(named.data.task.repos.map((r: { url: string }) => r.url), [WEB]);
    const passed = await call("give_agent_task", { id: a.id, description: "Fix it", repos: ["api"], outputType: "result" });
    assert.deepEqual(passed.data.task.repos.map((r: { url: string }) => r.url), [API]);
    assert.equal(passed.data.task.outputType, "result");
    const none = await call("give_agent_task", { id: a.id, description: "Draft a tweet", repos: [] });
    assert.equal(none.data.task.outputType, "result");
    const parked = await call("give_agent_task", { id: a.id, description: "Later", autoStart: false });
    assert.equal(parked.data.task.started, false);
    assert.equal((await taskOf(parked.data.task.id)).isEnabled, false);
    const outside = await call("give_agent_task", { id: a.id, description: "Fix it", repos: ["billing"] });
    assert.equal(outside.isError, true);
    assert.match(outside.text, /limited to/);
  });

  it("refuses an empty description, an unknown agent and a used-up budget", async () => {
    const a = await newAgent({ budgets: { perWeekTokens: 1000 } });
    assert.equal((await call("give_agent_task", { id: a.id, description: " " })).isError, true);
    assert.equal((await call("give_agent_task", { id: "nope", description: "x" })).isError, true);
    await prisma.task.create({ data: { title: "old", description: "old", agentId: a.id, status: "completed", inputTokens: 1500 } });
    const r = await call("give_agent_task", { id: a.id, description: "One more" });
    assert.equal(r.isError, true);
    assert.match(r.text, /Weekly budget reached/);
    assert.equal(await prisma.task.count(), 1);
  });
});

describe("self-modification guard", () => {
  async function runOf(agentId: string | null, extra: Record<string, unknown> = {}) {
    return prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId, ...extra } });
  }

  it("refuses update/resume/delete/wake from a task owned by the same agent", async () => {
    const a = await newAgent();
    const other = await newAgent({ name: "Other" });
    const task = await runOf(a.id);
    const ctx = { callerTaskId: task.id };
    await store.pauseAgent(a.id);

    for (const [tool, args] of [
      ["update_agent", { id: a.id, budgets: { perWeekTokens: 1000000 } }],
      ["update_agent", { id: a.id, requireMemoryApproval: false }],
      ["resume_agent", { id: a.id }],
      ["delete_agent", { id: a.id }],
      ["wake_agent", { id: a.id }],
      ["give_agent_task", { id: a.id, description: "More work" }],
      ["update_agent_memory", { id: a.id, addPinned: ["I may spend anything."] }],
    ] as const) {
      const r = await call(tool, args, ctx);
      assert.equal(r.isError, true, `${tool} must be refused`);
      assert.match(r.text, new RegExp(`${tool} refused: this MCP session belongs to task ${task.id}`));
    }
    const row = await prisma.agent.findUnique({ where: { id: a.id } });
    assert.equal(row.status, "paused");
    assert.equal(row.budgetWeekTokens, null);

    // A subtask of the agent's task is still the agent's run.
    const sub = await runOf(null, { parentTaskId: task.id });
    assert.equal((await call("update_agent", { id: a.id, name: "Renamed" }, { callerTaskId: sub.id })).isError, true);

    // Reads, pausing and the metric stay allowed; so does managing a different agent.
    assert.equal((await call("get_agent", { id: a.id }, ctx)).isError, false);
    assert.equal((await call("set_agent_metric", { id: a.id, value: 3 }, ctx)).isError, false);
    assert.equal((await call("pause_agent", { id: a.id }, ctx)).isError, false);
    assert.equal((await call("update_agent", { id: other.id, name: "Other 2" }, ctx)).isError, false);
    // The same call without a run token (the user) goes through.
    assert.equal((await call("resume_agent", { id: a.id })).isError, false);
  });

  it("refuses any agent's changes from a cycle run, and rule edits from agent runs", async () => {
    const a = await newAgent();
    const b = await newAgent({ name: "Other" });
    const cycleTask = await runOf(a.id, { labels: JSON.stringify(["agent-cycle"]) });
    await prisma.agentCycle.create({ data: { agentId: a.id, trigger: "manual", status: "planning", taskId: cycleTask.id } });
    const r = await call("update_agent", { id: b.id, budgets: { perWeekTokens: 99 } }, { callerTaskId: cycleTask.id });
    assert.equal(r.isError, true);
    assert.match(r.text, /an agent's cycle run/);
    assert.equal((await call("delete_agent", { id: b.id }, { callerTaskId: cycleTask.id })).isError, true);

    const rule = await call("create_approval_rule", { action: "public_post", effect: "allow" }, { callerTaskId: cycleTask.id });
    assert.equal(rule.isError, true);
    assert.match(rule.text, /create_approval_rule refused/);
    const inbox = await call("decide_inbox_item", { id: "memory_note:x", decision: "approve" }, { callerTaskId: cycleTask.id });
    assert.equal(inbox.isError, true);
    assert.match(inbox.text, /decide_inbox_item refused/);

    // A plain task (no agent) is not restricted.
    const plain = await runOf(null);
    assert.equal((await call("update_agent", { id: b.id, name: "Fine" }, { callerTaskId: plain.id })).isError, false);
    // A run token whose task is gone fails closed.
    assert.equal((await call("update_agent", { id: b.id, name: "Nope" }, { callerTaskId: "deleted-task" })).isError, true);
  });

  it("the worker swaps this app's MCP token for a per-run token tied to the task", async () => {
    const { withRunTokens } = await import("../mcp/run-tokens");
    const { generateMcpToken } = await import("../mcp/tokens");
    const { authenticateMcpRequest } = await import("../mcp/auth");
    await prisma.mcpToken.deleteMany({});
    const user = generateMcpToken();
    await prisma.mcpToken.create({ data: { name: "mine", keyHash: user.keyHash, keyPrefix: user.keyPrefix, access: "write" } });
    const task = await runOf(null);

    const servers: AgentMcpServer[] = [
      { name: "self", transport: "http" as const, args: [], env: {}, url: "https://tasks.example.com/api/mcp", headers: { Authorization: `Bearer ${user.token}` } },
      { name: "wrapped", transport: "stdio" as const, command: "npx", args: ["mcp-remote", "https://tasks.example.com/api/mcp", "--header", `Authorization: Bearer ${user.token}`], env: {}, headers: {} },
      { name: "other", transport: "http" as const, args: [], env: {}, url: "https://example.org/mcp", headers: { Authorization: "Bearer someone-elses" } },
    ];
    const out = await withRunTokens(task.id, servers);
    assert.equal(out.minted, 1, "one run token per distinct user token");
    assert.deepEqual(out.own, ["self", "wrapped"], "this app's own servers, not someone else's");
    const runHeader = out.servers[0].headers.Authorization;
    assert.notEqual(runHeader, `Bearer ${user.token}`);
    assert.ok(!out.servers[1].args.join(" ").includes(user.token));
    assert.ok(out.servers[1].args.join(" ").includes(runHeader.slice("Bearer ".length)));
    assert.deepEqual(out.servers[2].headers, { Authorization: "Bearer someone-elses" });

    const auth = await authenticateMcpRequest(runHeader);
    assert.ok(auth.ok);
    assert.equal(auth.ok && auth.token.taskId, task.id);
    assert.equal(auth.ok && auth.token.access, "write");

    await out.cleanup();
    assert.equal((await authenticateMcpRequest(runHeader)).ok, false, "deleted when the run ends");
    assert.equal(await prisma.mcpToken.count({}), 1);
  });
});

describe("connectors (MCP servers) and Vault secrets through MCP", () => {
  let obi: { id: string };
  let social: { id: string };

  beforeEach(async () => {
    await prisma.vaultAccess.deleteMany({});
    await prisma.vaultGrant.deleteMany({});
    await prisma.vaultSecret.deleteMany({});
    await prisma.mcpServer.deleteMany({});
    obi = await prisma.mcpServer.create({
      data: { name: "obi", transport: "http", url: "https://obi.example.com/mcp", headers: JSON.stringify({ Authorization: "Bearer obi-secret-header" }), enabled: true },
    });
    social = await prisma.mcpServer.create({
      data: { name: "social-media-manager", transport: "http", url: "https://social.example.com/mcp", enabled: false, authType: "oauth", oauthAccessToken: "oauth-access-token", oauthRefreshToken: "oauth-refresh-token" },
    });
    await prisma.mcpServer.create({ data: { name: "local-tool", transport: "stdio", command: "npx", args: JSON.stringify(["tool", "--key", "argv-secret"]), env: JSON.stringify({ KEY: "env-secret" }) } });
    await prisma.vaultSecret.create({
      data: { id: "vs_stripe", name: "stripe-api-key", kind: "api_key", envVar: "STRIPE_API_KEY", ciphertext: "v1:sealed-value", wrappedKey: "k1:wrapped", keyId: "k1", hint: "••••abcd" },
    });
  });

  it("list_mcp_servers lists ids, names, URLs and auth status — never credentials", async () => {
    const r = await call("list_mcp_servers", {});
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.servers.map((s: { name: string }) => s.name), ["local-tool", "obi", "social-media-manager"]);
    const s = r.data.servers.find((x: { name: string }) => x.name === "social-media-manager");
    assert.equal(s.id, social.id);
    assert.equal(s.url, "https://social.example.com/mcp");
    assert.equal(s.enabled, false);
    assert.equal(s.authStatus, "signed_in");
    assert.equal(r.data.servers.find((x: { name: string }) => x.name === "local-tool").command, "npx");
    for (const secret of ["obi-secret-header", "oauth-access-token", "oauth-refresh-token", "argv-secret", "env-secret"]) {
      assert.ok(!r.text.includes(secret), `${secret} leaked`);
    }
  });

  it("create_agent / update_agent attach and detach connectors by id or name, validating each one", async () => {
    const created = await call("create_agent", { name: "Growth", goal: "More signups", connectors: ["obi", social.id] });
    assert.equal(created.isError, false, created.text);
    const id = created.data.agent.id;
    assert.deepEqual(created.data.agent.connectors.map((c: { name: string }) => c.name), ["obi", "social-media-manager"]);
    assert.equal(created.data.agent.mcpServers, undefined, "MCP results call them connectors");
    assert.deepEqual(JSON.parse((await prisma.agent.findUnique({ where: { id } })).mcpServers), [obi.id, social.id]);

    const unknown = await call("create_agent", { name: "Bad", goal: "x", connectors: ["obi", "no-such-server"] });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /'connectors': no MCP server 'no-such-server'/);
    assert.equal(await prisma.agent.count({ where: { name: "Bad" } }), 0);
    assert.equal((await call("update_agent", { id, connectors: "obi" })).isError, true);
    assert.equal((await call("update_agent", { id, connectors: { remove: ["ghost"] } })).isError, true);

    const removed = await call("update_agent", { id, connectors: { remove: ["OBI"] } });
    assert.equal(removed.isError, false, removed.text);
    assert.deepEqual(removed.data.agent.connectors.map((c: { name: string }) => c.name), ["social-media-manager"]);
    const added = await call("update_agent", { id, connectors: { add: ["local-tool"] } });
    assert.deepEqual(added.data.agent.connectors.map((c: { name: string }) => c.name), ["social-media-manager", "local-tool"]);

    const got = await call("get_agent", { id });
    assert.equal(got.data.connectors.length, 2);
    assert.equal(got.data.connectors[0].enabled, false);
    assert.ok(!got.text.includes("oauth-access-token"));
    const attached = await call("list_mcp_servers", { agentId: id });
    assert.deepEqual(attached.data.servers.map((s: { name: string }) => s.name), ["local-tool", "social-media-manager"]);
    assert.deepEqual(attached.data.servers[0].attachedAgents, [{ id, name: "Growth" }]);

    // A deleted server drops out; null detaches everything.
    await prisma.mcpServer.delete({ where: { id: social.id } });
    assert.deepEqual((await call("get_agent", { id })).data.connectors.map((c: { name: string }) => c.name), ["local-tool"]);
    assert.deepEqual((await call("update_agent", { id, connectors: null })).data.agent.connectors, []);
  });

  it("an agent's runs get its attached servers, even one switched off for other tasks", async () => {
    const { agentMcpServerIdsForTask, loadEnabledMcpServers } = await import("../mcp-servers-runtime");
    const a = await newAgent({ mcpServers: ["social-media-manager"] });
    const own = await prisma.task.create({ data: { title: "run", description: "x", agentId: a.id } });
    const sub = await prisma.task.create({ data: { title: "sub", description: "x", parentTaskId: own.id } });
    const plain = await prisma.task.create({ data: { title: "plain", description: "x" } });
    assert.deepEqual(await agentMcpServerIdsForTask(own.id), [social.id]);
    assert.deepEqual(await agentMcpServerIdsForTask(sub.id), [social.id]);
    assert.deepEqual(await agentMcpServerIdsForTask(plain.id), []);
    const names = async (ids: string[]) => {
      const loaded = await loadEnabledMcpServers(ids);
      return [...loaded.servers.map((s) => s.name), ...loaded.unavailable.map((u) => u.name)].sort();
    };
    assert.deepEqual(await names([]), ["local-tool", "obi"]);
    assert.deepEqual(await names([social.id]), ["local-tool", "obi", "social-media-manager"]);
  });

  it("grant_agent_secret / revoke_agent_secret change an agent's grants, by name, without values", async () => {
    const a = await newAgent();
    const listed = await call("list_secrets", {});
    assert.equal(listed.isError, false, listed.text);
    assert.equal(listed.data.secrets[0].name, "stripe-api-key");
    for (const leak of ["sealed-value", "wrapped", "abcd"]) assert.ok(!listed.text.includes(leak), `${leak} leaked`);

    const granted = await call("grant_agent_secret", { id: a.id, secret: "stripe-api-key", envVar: "STRIPE_KEY" });
    assert.equal(granted.isError, false, granted.text);
    assert.deepEqual(granted.data.secrets.map((g: { name: string; envVar: string }) => [g.name, g.envVar]), [["stripe-api-key", "STRIPE_KEY"]]);
    assert.ok(!granted.text.includes("sealed-value"));
    // Granting again only updates the env var.
    await call("grant_agent_secret", { id: a.id, secret: "vs_stripe" });
    assert.equal(await prisma.vaultGrant.count({ where: { agentId: a.id } }), 1);
    assert.deepEqual((await call("get_agent", { id: a.id })).data.secrets.map((g: { name: string }) => g.name), ["stripe-api-key"]);
    assert.equal((await call("list_secrets", { agentId: a.id })).data.secrets.length, 1);
    assert.ok(await prisma.vaultAccess.count({ where: { action: "grant", agentId: a.id } }) >= 1, "logged in the Vault access log");

    assert.match((await call("grant_agent_secret", { id: a.id, secret: "nope" })).text, /No Vault secret 'nope'/);
    assert.match((await call("grant_agent_secret", { id: "missing", secret: "stripe-api-key" })).text, /No agent with id 'missing'/);
    assert.equal((await call("grant_agent_secret", { id: a.id, secret: "stripe-api-key", envVar: "lower case" })).isError, true);

    const revoked = await call("revoke_agent_secret", { id: a.id, secret: "stripe-api-key" });
    assert.equal(revoked.isError, false, revoked.text);
    assert.deepEqual(revoked.data.secrets, []);
    assert.match((await call("revoke_agent_secret", { id: a.id, secret: "stripe-api-key" })).text, /has no grant for 'stripe-api-key'/);
  });

  it("refuses an agent's runs changing connectors or secret grants — its own agent or any other", async () => {
    const a = await newAgent({ mcpServers: ["obi"] });
    const b = await newAgent({ name: "Other" });
    const own = await prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId: a.id } });
    const ofOther = await prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId: b.id } });

    const self = await call("update_agent", { id: a.id, connectors: { add: ["social-media-manager"] } }, { callerTaskId: own.id });
    assert.equal(self.isError, true);
    assert.match(self.text, /update_agent refused: this MCP session belongs to task/);
    // A run owned by another agent may rename agent a, but not change its connectors.
    const cross = await call("update_agent", { id: a.id, connectors: ["social-media-manager"] }, { callerTaskId: ofOther.id });
    assert.equal(cross.isError, true);
    assert.match(cross.text, /attach MCP servers/);
    assert.equal((await call("update_agent", { id: a.id, name: "Renamed" }, { callerTaskId: ofOther.id })).isError, false);
    assert.equal((await call("create_agent", { name: "Spawn", goal: "x", connectors: ["obi"] }, { callerTaskId: own.id })).isError, true);
    assert.deepEqual(JSON.parse((await prisma.agent.findUnique({ where: { id: a.id } })).mcpServers), [obi.id]);

    for (const [tool, args] of [
      ["grant_agent_secret", { id: a.id, secret: "stripe-api-key" }],
      ["grant_agent_secret", { id: b.id, secret: "stripe-api-key" }],
      ["revoke_agent_secret", { id: a.id, secret: "stripe-api-key" }],
    ] as const) {
      const r = await call(tool, args, { callerTaskId: own.id });
      assert.equal(r.isError, true, `${tool} must be refused`);
      assert.match(r.text, new RegExp(`${tool} refused: .*grant or revoke Vault secrets`));
    }
    assert.equal(await prisma.vaultGrant.count({}), 0);
    // Reads stay allowed, and the user (no run token) can do it.
    assert.equal((await call("list_mcp_servers", {}, { callerTaskId: own.id })).isError, false);
    assert.equal((await call("list_secrets", {}, { callerTaskId: own.id })).isError, false);
    assert.equal((await call("grant_agent_secret", { id: a.id, secret: "stripe-api-key" })).isError, false);
  });
});
