// Deleting an agent's tasks, through every delete path, keeps its budget usage and its recent
// outcomes; and the history's limits never change the totals.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { createTempDatabase } from "./helpers/temp-db";
import { HISTORY_MAX_RECORDS, planHistoryPrune } from "../agent-history";

const tmp = createTempDatabase("ctm-taskdel-");
process.env.WORKSPACES_PATH = path.join(tmp.dir, "workspaces");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let agents: typeof import("../agents-store");
let del: typeof import("../task-delete-store");

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const req = (method: string, body: unknown) => new NextRequest("http://localhost/api/x", { method, body: JSON.stringify(body) });

before(async () => {
  prisma = (await import("../db")).prisma;
  agents = await import("../agents-store");
  del = await import("../task-delete-store");
});

beforeEach(async () => {
  await prisma.agentFeedback.deleteMany({});
  await prisma.agentTaskRecord.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.agent.deleteMany({});
  await prisma.setting.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

async function seed() {
  const agent = await prisma.agent.create({ data: { name: "a", goal: "g" } });
  const usage = { inputTokens: 100, outputTokens: 20, cacheCreationTokens: 5, cacheReadTokens: 9999, estimatedCost: 0.5 };
  const base = { description: "d", agentId: agent.id, status: "completed", reviewStatus: "done", ...usage };
  const work = await prisma.task.create({ data: { ...base, title: "Document /users", changeRequestCount: 1, logs: { create: { content: "Wrote the users page.", level: "info" } } } });
  const plan = await prisma.task.create({ data: { ...base, title: "Agent cycle: a", labels: '["agent-cycle"]' } });
  const old = await prisma.task.create({ data: { ...base, title: "Old work", createdAt: ago(20) } });
  await prisma.agentFeedback.create({ data: { agentId: agent.id, taskId: work.id, kind: "approved", source: "user", text: "Nice table" } });
  return { agentId: agent.id as string, ids: [work.id, plan.id, old.id] as string[], work };
}

const paths: Record<string, (ids: string[]) => Promise<unknown>> = {
  "the Delete button": async (ids) => { const { deleteTask } = await import("../task-actions"); for (const id of ids) assert.ok((await deleteTask(id)).ok); },
  "clear done": async (ids) => (await import("../../app/api/tasks/clear-done/route")).POST(req("POST", { ids })),
  "delete by status": async () => (await import("../../app/api/tasks/delete-by-status/route")).DELETE(req("DELETE", { status: "completed" })),
  "delete all": async () => (await import("../../app/api/tasks/route")).DELETE(),
  "automatic cleanup": async (ids) => {
    for (const id of ids) await prisma.$executeRawUnsafe(`UPDATE "Task" SET "updatedAt" = ? WHERE id = ?`, ago(4).toISOString(), id);
    await (await import("../cleanup")).runCleanup(prisma);
  },
};

describe("deleting an agent's tasks", () => {
  for (const [name, run] of Object.entries(paths)) {
    it(`${name}: budget usage and recent outcomes survive`, async () => {
      const s = await seed();
      const before = await agents.agentSpend(s.agentId);
      assert.deepEqual([before.week.tokens, before.goal.tokens], [250, 375]);
      await run(s.ids);
      assert.equal(await prisma.task.count({}), 0);
      assert.deepEqual(await agents.agentSpend(s.agentId), before);

      let summary = "";
      await agents.wakeAgent(s.agentId);
      await agents.runAgentCycleTick(new Date(), {
        triage: async (text) => { summary = text; return { text: '{"work":false,"reason":"none"}', model: "m", inputTokens: 0, outputTokens: 0, cost: 0 }; },
        readActions: () => null,
      });
      assert.match(summary, /Document \/users \(completed, approved by the user, changes requested 1×, task since deleted, .*\) — Wrote the users page\./);
      assert.match(summary, /Nice table/);
      assert.doesNotMatch(summary, /Agent cycle: a/);
    });
  }

  it("the self-review still knows a deleted task's title and failure", async () => {
    const s = await seed();
    await prisma.task.update({ where: { id: s.ids[2] }, data: { status: "failed" } });
    await del.deleteTaskRows(prisma, s.ids);
    const { loadReviewInput } = await import("../agent-self-review-store");
    const input = await loadReviewInput(await prisma.agent.findUnique({ where: { id: s.agentId } }), ago(30), new Date());
    assert.equal(input.reviews[0].title, "Document /users");
    assert.deepEqual(input.failures.map((f) => f.title), ["Old work"]);
  });

  it("keeps nothing for tasks without an agent, and unlinks dependents", async () => {
    const t = await prisma.task.create({ data: { title: "t", description: "d" } });
    const dep = await prisma.task.create({ data: { title: "dep", description: "d", dependsOnTaskId: t.id } });
    assert.equal(await del.deleteTaskRows(prisma, [t.id, "missing"]), 1);
    assert.equal(await prisma.agentTaskRecord.count({}), 0);
    assert.equal((await prisma.task.findUnique({ where: { id: dep.id } })).dependsOnTaskId, null);
  });

  it("no other code deletes tasks", () => {
    const root = path.resolve(__dirname, "../..");
    const found: string[] = [];
    for (const f of fs.readdirSync(root, { recursive: true }) as string[]) {
      if (!/\.tsx?$/.test(f) || /generated|__tests__/.test(f) || f.endsWith("task-delete-store.ts")) continue;
      if (/\btask\.delete(Many)?\(/.test(fs.readFileSync(path.join(root, f), "utf8"))) found.push(f);
    }
    assert.deepEqual(found, [], "use deleteTaskRows()");
  });
});

describe("history limits", () => {
  const record = (i: number, created: Date, updated = created) =>
    ({ taskId: `t${i}`, inputTokens: 10, outputTokens: 0, cacheCreationTokens: 0, estimatedCost: 0.1, taskCreatedAt: created, taskUpdatedAt: updated });

  it("forgets by age and count, but never what the weekly budget still needs", () => {
    const now = new Date();
    assert.deepEqual(planHistoryPrune([record(1, ago(100)), record(2, ago(50))], now).taskIds, ["t1"]);
    const many = Array.from({ length: HISTORY_MAX_RECORDS + 2 }, (_, i) => record(i, ago(20 + i / 100)));
    assert.deepEqual(planHistoryPrune(many, now).taskIds, [`t${HISTORY_MAX_RECORDS}`, `t${HISTORY_MAX_RECORDS + 1}`]);
    assert.deepEqual(planHistoryPrune(many.map((r) => ({ ...r, taskCreatedAt: ago(2) })), now).taskIds, []);
  });

  it("pruning leaves the totals unchanged", async () => {
    const s = await seed();
    await del.deleteTaskRows(prisma, s.ids);
    const before = await agents.agentSpend(s.agentId);
    await prisma.agentTaskRecord.update({ where: { taskId: s.ids[2] }, data: { taskCreatedAt: ago(120), taskUpdatedAt: ago(119) } });
    assert.equal(await del.pruneAgentHistory(prisma), 1);
    assert.equal(await prisma.agentTaskRecord.count({}), 2);
    assert.deepEqual(await agents.agentSpend(s.agentId), before);
    assert.equal(await del.pruneAgentHistory(prisma), 0);
  });
});
