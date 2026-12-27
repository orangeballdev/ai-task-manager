// Running a recurring template on demand against a throwaway database: start_task (MCP) and
// startTask() (also behind POST /api/v1/tasks/[id]/start) create one queued run of the
// template, "Run now" (runTemplateNow) creates up to 50, and every run gets the same columns
// as the worker's cron (createRunsFromTemplate / templateRunData). The template is never
// changed — paused stays paused, lastScheduledAt and runCount stay put — an agent that must
// ask before creating tasks can't start a template, and ordinary tasks start as before.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";
import { WebhookRunGuard } from "../webhook-assistant";

const tmp = createTempDatabase("ctm-run-now-");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let actions: typeof import("../task-actions");
let config: McpServerConfig<unknown>;
let nextId = 1;

async function call(name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = {}) {
  const res = await handleMcpMessage({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, config, { access: "write", ctx });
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

const LAST_SCHEDULED = new Date("2026-12-20T09:00:00.000Z");

async function newTemplate(extra: Record<string, unknown> = {}) {
  return prisma.task.create({
    data: {
      title: "Weekly report",
      description: "Write the weekly report",
      context: "Use last week's numbers",
      isRecurringTemplate: true,
      cronExpression: "0 9 * * 1",
      isEnabled: true,
      maxRuns: 5,
      runCount: 2,
      lastScheduledAt: LAST_SCHEDULED,
      provider: "claude",
      model: "claude-sonnet",
      pushToMain: false,
      targetBranch: "develop",
      createPR: true,
      useSmartProvider: true,
      contextFiles: JSON.stringify(["docs/report.md"]),
      priority: "high",
      effort: "high",
      toolAccess: JSON.stringify({ webSearch: true }),
      allowSubtasks: true,
      workload: "general",
      outputType: "result",
      repos: { create: [{ alias: "web", url: "https://github.com/acme/web.git", branch: "main" }] },
      ...extra,
    },
    include: { repos: true },
  });
}

async function runsOf(templateId: string) {
  return prisma.task.findMany({ where: { recurringTemplateId: templateId }, include: { repos: true }, orderBy: { position: "asc" } });
}

/** The template's schedule state, which no manual run may change. */
async function scheduleState(id: string) {
  const t = await prisma.task.findUnique({ where: { id } });
  return { isEnabled: t.isEnabled, lastScheduledAt: t.lastScheduledAt?.toISOString() ?? null, runCount: t.runCount, maxRuns: t.maxRuns, status: t.status, cronExpression: t.cronExpression };
}

before(async () => {
  prisma = (await import("../db")).prisma;
  actions = await import("../task-actions");
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.approvalRequest.deleteMany({});
  await prisma.agentCycle.deleteMany({});
  await prisma.taskRepo.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.agent.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("templateRunData", () => {
  it("copies every field a scheduled run uses and links the run to its template", () => {
    const data = actions.templateRunData(
      {
        id: "tpl", title: "T", description: "D", context: null, provider: "claude", model: null, pushToMain: true,
        targetBranch: null, createPR: false, aiProviderId: "", useSmartProvider: false, contextFiles: '["a.md"]',
        priority: "urgent", effort: "low", toolAccess: null, connectors: '["notion"]', allowSubtasks: false,
        workload: "", outputType: "", workloadOptions: null, storageInputs: null, storageOutput: null,
        repos: [{ alias: "r", url: "u", branch: "", branchAgent: null, targetBranchAgent: null }, { alias: "a", url: "v", branch: "agent", branchAgent: "Fixer", targetBranchAgent: "Fixer" }],
      },
      7,
    );
    assert.equal(data.recurringTemplateId, "tpl");
    assert.equal(data.position, 7);
    assert.equal(data.contextFiles, '["a.md"]');
    assert.equal(data.priority, "urgent");
    assert.equal(data.effort, "low");
    assert.equal(data.useSmartProvider, false);
    assert.equal(data.aiProviderId, null, "an empty provider id becomes null");
    assert.equal(data.connectors, '["notion"]');
    assert.equal(data.workload, "coding");
    assert.equal(data.outputType, "repository");
    assert.deepEqual(data.repos, {
      create: [
        { alias: "r", url: "u", branch: null, branchAgent: null, targetBranchAgent: null },
        { alias: "a", url: "v", branch: "agent", branchAgent: "Fixer", targetBranchAgent: "Fixer" },
      ],
    });
    assert.equal("isRecurringTemplate" in data, false, "a run is never a template");
    assert.equal("cronExpression" in data, false);
  });
});

describe("start_task on a recurring template", () => {
  it("creates one queued run of an enabled template and returns the run, not the template", async () => {
    const tpl = await newTemplate();
    const before = await scheduleState(tpl.id);
    const r = await call("start_task", { id: tpl.id });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.createdRun, true);
    assert.deepEqual(r.data.fromRecurringTemplate, { id: tpl.id, title: "Weekly report" });
    assert.match(r.data.message, /new run of the recurring task "Weekly report"/);
    assert.notEqual(r.data.task.id, tpl.id);
    assert.equal(r.data.task.recurringTemplateId, tpl.id);
    assert.equal(r.data.task.status, "pending");
    assert.equal(r.data.task.enabled, true);

    const runs = await runsOf(tpl.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].id, r.data.task.id);
    assert.equal(runs[0].isRecurringTemplate, false);
    assert.deepEqual(await scheduleState(tpl.id), before, "the template's schedule and run count are unchanged");
  });

  it("runs a paused template without enabling it", async () => {
    const tpl = await newTemplate({ isEnabled: false });
    const r = await call("start_task", { id: tpl.id });
    assert.equal(r.isError, false, r.text);
    const runs = await runsOf(tpl.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].isEnabled, true, "the run itself is queued");
    assert.equal(runs[0].status, "pending");
    const state = await scheduleState(tpl.id);
    assert.equal(state.isEnabled, false, "the schedule stays paused");
    assert.equal(state.runCount, 2);
    assert.equal(state.lastScheduledAt, LAST_SCHEDULED.toISOString());
  });

  it("works on a template that has used up its maxRuns, without counting the run", async () => {
    const tpl = await newTemplate({ maxRuns: 2, runCount: 2 });
    assert.equal((await call("start_task", { id: tpl.id })).isError, false);
    assert.deepEqual((await scheduleState(tpl.id)).runCount, 2);
  });

  it("copies the template's fields to the run like a scheduled run", async () => {
    const tpl = await newTemplate();
    await call("start_task", { id: tpl.id });
    const [run] = await runsOf(tpl.id);
    for (const key of ["title", "description", "context", "provider", "model", "pushToMain", "targetBranch", "createPR", "useSmartProvider", "contextFiles", "priority", "effort", "toolAccess", "allowSubtasks", "workload", "outputType"]) {
      assert.deepEqual(run[key], tpl[key], `${key} is copied`);
    }
    assert.deepEqual(run.repos.map((r: { alias: string; url: string; branch: string | null }) => ({ alias: r.alias, url: r.url, branch: r.branch })), [{ alias: "web", url: "https://github.com/acme/web.git", branch: "main" }]);
  });

  it("is not idempotent on a template: every call creates another run", async () => {
    const tpl = await newTemplate();
    const a = await call("start_task", { id: tpl.id });
    const b = await call("start_task", { id: tpl.id });
    assert.notEqual(a.data.task.id, b.data.task.id);
    assert.equal((await runsOf(tpl.id)).length, 2);
    const tool = config.tools.find((t) => t.name === "start_task") as unknown as { annotations?: { idempotentHint?: boolean } };
    assert.equal(tool.annotations?.idempotentHint, false);
  });

  it("is refused for an agent run that must ask before creating tasks, and creates nothing", async () => {
    const tpl = await newTemplate();
    const strict = await prisma.agent.create({ data: { name: "Strict", goal: "g", requireTaskApproval: true } });
    const free = await prisma.agent.create({ data: { name: "Free", goal: "g" } });
    const run = (agentId: string) => prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId } });

    const refused = await call("start_task", { id: tpl.id }, { callerTaskId: (await run(strict.id)).id });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /start_task refused/);
    assert.equal((await runsOf(tpl.id)).length, 0);

    const ok = await call("start_task", { id: tpl.id }, { callerTaskId: (await run(free.id)).id });
    assert.equal(ok.isError, false, ok.text);
    assert.equal((await runsOf(tpl.id)).length, 1);
  });

  it("still lets a strict agent run start an ordinary task (no task is created)", async () => {
    const strict = await prisma.agent.create({ data: { name: "Strict", goal: "g", requireTaskApproval: true } });
    const caller = await prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId: strict.id } });
    const task = await prisma.task.create({ data: { title: "Plain", description: "x", status: "failed", isEnabled: false } });
    const r = await call("start_task", { id: task.id }, { callerTaskId: caller.id });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.task.id, task.id);
  });
});

describe("startTask on ordinary tasks", () => {
  it("re-queues the task itself exactly as before", async () => {
    const task = await prisma.task.create({
      data: { title: "Plain", description: "x", status: "failed", isEnabled: false, nextRetryAt: new Date(), scheduledFor: new Date() },
    });
    const r = await actions.startTask(task.id);
    assert.ok(r.ok);
    assert.equal(r.value.template, null);
    assert.equal(r.value.task.id, task.id);
    assert.equal(r.value.task.status, "pending");
    assert.equal(r.value.task.isEnabled, true);
    assert.equal(r.value.task.nextRetryAt, null);
    assert.equal(r.value.task.scheduledFor, null);
    assert.equal(await prisma.task.count(), 1, "no task is created");

    const mcp = await call("start_task", { id: task.id });
    assert.equal(mcp.data.createdRun, undefined);
    assert.equal(mcp.data.fromRecurringTemplate, undefined);
    assert.equal(mcp.data.message, "Task queued. The worker will pick it up shortly.");
  });

  it("keeps refusing running, review-only and unknown tasks", async () => {
    const running = await prisma.task.create({ data: { title: "R", description: "x", status: "running" } });
    const review = await prisma.task.create({ data: { title: "V", description: "x", status: "completed", reviewOnly: true } });
    const a = await actions.startTask(running.id);
    assert.ok(!a.ok && a.status === 409 && a.code === "already_running");
    const b = await actions.startTask(review.id);
    assert.ok(!b.ok && b.status === 409 && b.code === "review_only");
    const c = await actions.startTask("nope");
    assert.ok(!c.ok && c.status === 404);
  });
});

describe("Run now (runTemplateNow) and the cron's shared run creation", () => {
  it("creates several runs at once, capped at 50, leaving the schedule alone", async () => {
    const tpl = await newTemplate({ isEnabled: false });
    const before = await scheduleState(tpl.id);
    const three = await actions.runTemplateNow(tpl.id, 3);
    assert.ok(three.ok);
    assert.equal(three.value.runs.length, 3);
    const positions = three.value.runs.map((r) => r.position);
    assert.deepEqual(positions, [...positions].sort((x, y) => x - y), "queued in order at the end of the board");
    const many = await actions.runTemplateNow(tpl.id, 500);
    assert.ok(many.ok);
    assert.equal(many.value.runs.length, actions.MAX_RUNS_PER_REQUEST);
    assert.deepEqual(await scheduleState(tpl.id), before);
  });

  it("refuses an id that isn't a recurring template", async () => {
    const task = await prisma.task.create({ data: { title: "Plain", description: "x" } });
    const r = await actions.runTemplateNow(task.id);
    assert.ok(!r.ok && r.status === 404);
  });

  it("gives Run now and start_task runs the same columns", async () => {
    const tpl = await newTemplate();
    await actions.runTemplateNow(tpl.id);
    await actions.startTask(tpl.id);
    const [a, b] = await runsOf(tpl.id);
    const perRun = new Set(["id", "position", "createdAt", "updatedAt", "repos"]);
    const strip = (t: Record<string, unknown> & { repos: { alias: string; url: string; branch: string | null }[] }) => ({
      ...Object.fromEntries(Object.entries(t).filter(([k]) => !perRun.has(k))),
      repos: t.repos.map((r) => ({ alias: r.alias, url: r.url, branch: r.branch })),
    });
    assert.deepEqual(strip(a), strip(b));
  });
});

describe("webhook guardrails", () => {
  it("count start_task toward maxTasksPerEvent only when it creates a run", () => {
    const guard = new WebhookRunGuard({ allowedActions: ["start_task"], maxTasksPerEvent: 1 }, "hook");
    assert.equal(guard.review({ toolName: "start_task", input: {}, taskCount: 0 }), null, "an ordinary start creates nothing");
    assert.equal(guard.review({ toolName: "start_task", input: {}, taskCount: 1 }), null);
    assert.match(guard.review({ toolName: "start_task", input: {}, taskCount: 1 }) ?? "", /at most 1/);
  });
});
