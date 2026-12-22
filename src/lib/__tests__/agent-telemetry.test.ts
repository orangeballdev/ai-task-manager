// Agent telemetry end to end: a real cycle (throwaway database, scripted triage) and its task runs
// under traceTaskRun() produce one trace per cycle (agent.cycle → triage call and planning run),
// linked task runs, ctm.agent.* tags on every span, and per-agent metrics that count each run once.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { context, trace, type Attributes } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { createTempDatabase } from "./helpers/temp-db";
import { ambientSpanProcessor, spanIdGenerator } from "../otel-context";
import { cycleSpanIds, runDelta } from "../agent-telemetry";
import type { CycleDeps } from "../agents-store";

const tmp = createTempDatabase("ctm-agent-telemetry-");
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ idGenerator: spanIdGenerator, spanProcessors: [ambientSpanProcessor, new SimpleSpanProcessor(exporter)] });

let metrics: { name: string; value: number; attrs: Attributes }[] = [];
const instrument = (name: string) => {
  const push = (value: number, attrs: Attributes = {}) => { metrics.push({ name, value, attrs }); };
  return { add: push, record: push };
};

let store: typeof import("../agents-store");
let worker: typeof import("../../worker/telemetry");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;

const spans = (name: string) => exporter.getFinishedSpans().filter((s) => s.name === name);
const metric = (name: string) => metrics.filter((m) => m.name === name);

function deps(work: boolean, actions: unknown = {}): CycleDeps {
  return {
    triage: async () => {
      trace.getTracer("test").startSpan("chat fast-model").end();
      return { text: JSON.stringify({ work, reason: "because" }), model: "fast-model", inputTokens: 500, outputTokens: 20, cost: 0.001 };
    },
    resolveTier: async () => null,
    readActions: () => JSON.stringify(actions),
  };
}

async function newAgent(extra: Record<string, unknown> = {}) {
  const r = await store.createAgent({ name: "Docs keeper", goal: "Document it", repos: ["https://github.com/acme/api.git"], ...extra });
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}

async function wake(agentId: string): Promise<string> {
  const r = await store.wakeAgent(agentId);
  assert.ok(r.ok, JSON.stringify(r));
  return r.value.id;
}

/** One worker run of a task that spends `input`/`output` tokens and makes a model call. */
const runTask = (id: string, input = 1000, output = 100, status = "completed") => worker.traceTaskRun(prisma, id, async () => {
  trace.getTracer("test").startSpan("chat strong-model").end();
  const t = await prisma.task.findUnique({ where: { id } });
  await prisma.task.update({ where: { id }, data: { status, inputTokens: (t.inputTokens ?? 0) + input, outputTokens: (t.outputTokens ?? 0) + output, estimatedCost: (t.estimatedCost ?? 0) + 0.2 } });
});

before(async () => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
  (globalThis as Record<string, unknown>).__ctmOtel = { providers: { meter: { getMeter: () => ({ createCounter: instrument, createHistogram: instrument }) } } };
  store = await import("../agents-store");
  worker = await import("../../worker/telemetry");
  prisma = (await import("../db")).prisma;
});

beforeEach(async () => {
  await prisma.agentCycle.deleteMany({});
  await prisma.taskProposal.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.agent.deleteMany({});
  exporter.reset();
  metrics = [];
});

after(async () => {
  delete (globalThis as Record<string, unknown>).__ctmOtel;
  await prisma.$disconnect();
  tmp.cleanup();
});

describe("agent telemetry", () => {
  it("puts triage and the planning run in the cycle's trace, and links the tasks it created", async () => {
    const agent = await newAgent();
    const cycleId = await wake(agent.id);
    const d = deps(true, { summary: "One task.", tasks: [{ title: "Write docs", description: "Write the docs." }] });
    const planning = await store.processQueuedCycle(cycleId, d);
    assert.equal(planning?.status, "planning");
    assert.equal(spans("agent.cycle").length, 0, "emitted only once the cycle ends");
    await runTask(planning!.taskId!);
    const done = await store.finalizeCycle(cycleId, d);
    assert.equal(done?.status, "completed", done?.error ?? "");

    const ids = cycleSpanIds(cycleId);
    const [cycle] = spans("agent.cycle");
    assert.deepEqual({ traceId: cycle.spanContext().traceId, spanId: cycle.spanContext().spanId }, ids);
    assert.equal(cycle.parentSpanContext, undefined);
    const taskId = done!.actions.find((a) => a.type === "task")!.id!;
    assert.equal(cycle.attributes["ctm.agent.name"], "Docs keeper");
    assert.equal(cycle.attributes["ctm.agent.cycle.trigger"], "manual");
    assert.equal(cycle.attributes["ctm.agent.cycle.triage"], "work");
    assert.equal(cycle.attributes["ctm.agent.cycle.outcome"], "completed");
    assert.equal(cycle.attributes["ctm.agent.cycle.actions.task"], 1);
    assert.deepEqual(cycle.attributes["ctm.agent.cycle.task_ids"], [taskId]);
    assert.ok(!Object.keys(cycle.attributes).some((k) => k.startsWith("gen_ai.")), "usage must not be counted twice");

    const [planningRun] = spans("task.run");
    for (const s of [spans("chat fast-model")[0], planningRun]) {
      assert.equal(s.spanContext().traceId, ids.traceId);
      assert.equal(s.parentSpanContext?.spanId, ids.spanId);
    }
    for (const s of [spans("chat fast-model")[0], planningRun, spans("chat strong-model")[0]]) {
      assert.equal(s.attributes["ctm.agent.id"], agent.id);
      assert.equal(s.attributes["ctm.agent.cycle.id"], cycleId);
      assert.equal(s.attributes["ctm.agent.run_kind"], "cycle");
    }

    exporter.reset();
    await runTask(taskId);
    const [run] = spans("task.run");
    assert.notEqual(run.spanContext().traceId, ids.traceId);
    assert.equal(run.links[0].context.spanId, ids.spanId);
    assert.equal(spans("chat strong-model")[0].attributes["ctm.agent.run_kind"], "task");
    assert.equal(run.attributes["ctm.agent.cycle.id"], cycleId);
  });

  it("finds the cycle of a task accepted from its proposal", async () => {
    const agent = await newAgent({ requireTaskApproval: true });
    const cycleId = await wake(agent.id);
    const d = deps(true, { tasks: [{ title: "Write docs", description: "Write the docs." }] });
    const planning = await store.processQueuedCycle(cycleId, d);
    await runTask(planning!.taskId!);
    const done = await store.finalizeCycle(cycleId, d);
    const proposalId = done!.actions.find((a) => a.type === "proposal")!.id!;
    const task = await prisma.task.create({ data: { title: "Write docs", description: "x", agentId: agent.id } });
    await prisma.taskProposal.update({ where: { id: proposalId }, data: { status: "accepted", taskId: task.id } });
    exporter.reset();
    await runTask(task.id);
    assert.equal(spans("task.run")[0].attributes["ctm.agent.cycle.id"], cycleId);
  });

  it("reports idle and interrupted cycles once each", async () => {
    const agent = await newAgent();
    await store.processQueuedCycle(await wake(agent.id), deps(false));
    const [idle] = spans("agent.cycle");
    assert.equal(idle.attributes["ctm.agent.cycle.outcome"], "idle");
    assert.equal(idle.attributes["ctm.agent.cycle.input_tokens"], 500);
    assert.equal(idle.attributes["ctm.agent.cycle.output_tokens"], 20);
    assert.equal(metric("ctm.agent.triage.cost")[0].value, 0.001);

    await prisma.agentCycle.create({ data: { agentId: agent.id, trigger: "schedule", status: "triaging", createdAt: new Date(Date.now() - 3_600_000) } });
    await store.runAgentCycleTick(new Date(), deps(false));
    await store.runAgentCycleTick(new Date(), deps(false));
    const outcomes = metric("ctm.agent.cycles").map((m) => m.attrs["ctm.agent.cycle.outcome"]);
    assert.deepEqual(outcomes, ["idle", "failed"]);
    assert.ok(metrics.every((m) => !("ctm.agent.cycle.id" in m.attrs)), "cycle ids would explode the series");
  });

  it("counts each run's own tokens, tagged with the agent", async () => {
    const agent = await newAgent();
    const task = await prisma.task.create({ data: { title: "Given", description: "x", agentId: agent.id } });
    await runTask(task.id, 1000, 100, "failed");
    await runTask(task.id, 300, 30);
    const input = metric("ctm.ai.tokens").filter((m) => m.attrs["gen_ai.token.type"] === "input");
    assert.deepEqual(input.map((m) => m.value), [1000, 300]);
    assert.ok(input.every((m) => m.attrs["ctm.agent.name"] === "Docs keeper" && m.attrs["ctm.agent.run_kind"] === "task"));
    assert.equal(spans("task.run")[0].links.length, 0);
    assert.equal(runDelta(1000, 200), 200);
  });

  it("leaves tasks without an agent untagged", async () => {
    const task = await prisma.task.create({ data: { title: "Plain", description: "x" } });
    await runTask(task.id);
    assert.ok(!Object.keys(spans("task.run")[0].attributes).some((k) => k.startsWith("ctm.agent.")));
  });
});
