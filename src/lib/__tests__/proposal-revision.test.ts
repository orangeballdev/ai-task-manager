// "Request changes" on a suggested task: the pure rules, and the whole round trip against a
// throwaway database (requested → rewritten by the worker → back for approval).
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { buildRevisionPrompt, parseRevisionFeedback, parseRevisionReply, revisionDiff } from "../proposal-revision";

const tmp = createTempDatabase("ctm-proposal-revision-");
let rev: typeof import("../proposal-revision-store");
let store: typeof import("../task-suggestions-store");
let inbox: typeof import("../inbox-store");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;

const current = { title: "Add tests", description: "Test X.\nUse jest.", rationale: "Untested", size: "s" };
const reply = (o: Record<string, unknown>) => async () => ({ text: JSON.stringify(o), model: "m", inputTokens: 100, outputTokens: 50, cost: 0.01 });

before(async () => {
  rev = await import("../proposal-revision-store");
  store = await import("../task-suggestions-store");
  inbox = await import("../inbox-store");
  prisma = (await import("../db")).prisma;
});
beforeEach(async () => {
  await prisma.taskProposal.deleteMany({});
  await prisma.agent.deleteMany({});
  await prisma.task.deleteMany({});
});
after(async () => { await prisma?.$disconnect?.(); tmp.cleanup(); });

async function seed(agent: Record<string, unknown> = {}, proposal: Record<string, unknown> = {}) {
  const a = await prisma.agent.create({ data: { name: "Docs bot", goal: "Good docs", ...agent } });
  return prisma.taskProposal.create({ data: { ...current, agentId: a.id, repoUrl: "https://github.com/acme/api.git", repoKey: "github.com/acme/api", repoAlias: "api", createdAt: new Date("2026-01-01"), ...proposal } });
}
const item = async (id: string) => (await inbox.loadInboxItems(prisma, null, { agentItems: true })).find((i) => i.id === `proposal:${id}`);

describe("rules", () => {
  it("needs feedback, within the limit", () => {
    assert.equal(parseRevisionFeedback("  ").ok, false);
    assert.equal(parseRevisionFeedback("x".repeat(4001)).ok, false);
    assert.deepEqual(parseRevisionFeedback(" Use vitest "), { ok: true, feedback: "Use vitest" });
  });
  it("the prompt has the proposal, the feedback and earlier rounds", () => {
    const p = buildRevisionPrompt({ proposal: current, repos: ["api"], context: "Mind the CI.", agent: null, earlier: ["Smaller"], feedback: "Use vitest" });
    for (const s of ["Use jest.", "Mind the CI.", "- Smaller", "Use vitest"]) assert.ok(p.includes(s), s);
  });
  it("reads a reply, keeping omitted fields; unusable replies are null", () => {
    assert.deepEqual(parseRevisionReply('```json\n{"description":"New","size":"huge"}\n```', current), { title: "Add tests", description: "New", rationale: "Untested", size: "s", note: null });
    for (const bad of ["sorry", '{"title":"T"}', "{broken}", JSON.stringify({ description: "x".repeat(20_001) })]) assert.equal(parseRevisionReply(bad, current), null);
  });
  it("the diff shows changes with their neighbours only", () => {
    const before = { title: "T", description: "a\nb\nc\nd\ne" };
    assert.deepEqual(revisionDiff(before, before), []);
    assert.deepEqual(revisionDiff(before, { title: "T", description: "a\nb\nc\nd\nE" }).map((l) => l.op + l.text), [" d", "-e", "+E"]);
  });
});

describe("request changes", () => {
  it("rewrites the proposal and brings it back to decide; no task until approved", async () => {
    const p = await seed();
    const r = await inbox.decideInboxItem({ id: `proposal:${p.id}`, decision: "reply", feedback: "Use vitest" });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(await item(p.id), undefined);
    // Neither decided nor requested again while it's being rewritten.
    for (const again of [await store.acceptProposal(p.id), await store.dismissProposal(p.id), await rev.requestProposalChanges(p.id, { feedback: "x" })]) {
      assert.equal(again.ok ? 200 : again.status, 409);
    }
    assert.equal(await rev.proposalRevisionTick(new Date(), { call: reply({ title: "Add tests", description: "Test X.\nUse vitest.", note: "Switched to vitest." }) }), 1);
    const it2 = await item(p.id);
    assert.ok(it2);
    assert.match(it2.tag, /^Revised/);
    assert.match(it2.summary, /Use vitest.*Switched to vitest/);
    assert.equal(it2.body, "Test X.\nUse vitest.");
    assert.equal(it2.preview?.kind, "diff");
    assert.ok(new Date(it2.createdAt) > p.createdAt, "a new version, so unread again");
    assert.equal(await prisma.task.count(), 0);
    const { agentSpend } = await import("../agents-store");
    assert.equal((await agentSpend(p.agentId)).week.tokens, 150);

    // A second round knows the first; approving then uses the revised text.
    await rev.requestProposalChanges(p.id, { feedback: "Also test Y" });
    let prompt = "";
    await rev.proposalRevisionTick(new Date(), { call: async (s) => { prompt = s; return reply({ description: "Test X and Y with vitest." })(); } });
    assert.match(prompt, /- Use vitest/);
    const ok = await store.acceptProposal(p.id);
    assert.ok(ok.ok, JSON.stringify(ok));
    assert.equal((await prisma.task.findUnique({ where: { id: ok.value.task.id } })).description, "Test X and Y with vitest.");
  });

  it("a failed, unavailable or interrupted rewrite brings it back unchanged with the reason", async () => {
    const p = await seed();
    const calls: [import("../proposal-revision-store").RevisionCall, RegExp][] = [
      [async () => { throw new Error("overloaded"); }, /overloaded/],
      [async () => null, /No AI model/],
      [async () => ({ text: "sorry", model: "m", inputTokens: 1, outputTokens: 1, cost: null }), /couldn't be read/],
    ];
    for (const [call, why] of calls) {
      assert.ok((await rev.requestProposalChanges(p.id, { feedback: "Use vitest" })).ok);
      await rev.proposalRevisionTick(new Date(), { call });
      const back = await item(p.id);
      assert.match(back?.summary ?? "", why);
      assert.equal(back?.body, current.description);
    }
    assert.ok((await rev.requestProposalChanges(p.id, { feedback: "Use vitest" })).ok);
    await prisma.proposalRevision.updateMany({ where: { status: "queued" }, data: { status: "running", startedAt: new Date(Date.now() - 3_600_000) } });
    await rev.proposalRevisionTick(new Date(), { call: async () => assert.fail("not run again") });
    assert.match((await item(p.id))?.summary ?? "", /interrupted/);
  });

  it("an agent without budget left makes no model call", async () => {
    const p = await seed({ budgetWeekTokens: 100 });
    await rev.requestProposalChanges(p.id, { feedback: "Use vitest" });
    await rev.proposalRevisionTick(new Date(), { call: async () => assert.fail("over budget") });
    assert.match((await item(p.id))?.summary ?? "", /budget/);
  });

  it("a planned task keeps its plan, and one that builds on it waits for the rewrite", async () => {
    const plan = (dep: string | null) => JSON.stringify({ repos: [{ url: "https://github.com/acme/api.git", alias: "api" }], context: "ctx", dependsOnProposalId: dep });
    const first = await seed({}, { taskPlan: plan(null) });
    const second = await prisma.taskProposal.create({ data: { ...current, agentId: first.agentId, repoUrl: "", repoKey: "", repoAlias: "", taskPlan: plan(first.id) } });
    await rev.requestProposalChanges(first.id, { feedback: "Use vitest" });
    const early = await store.acceptProposal(second.id);
    assert.equal(early.ok ? 200 : early.status, 409);
    await rev.proposalRevisionTick(new Date(), { call: reply({ description: "New" }) });
    assert.equal((await prisma.taskProposal.findUnique({ where: { id: first.id } })).taskPlan, plan(null));
  });

  it("needs feedback, and a decided or unknown proposal can't be changed", async () => {
    const p = await seed();
    const status = async (id: string, body: Record<string, unknown>) => { const r = await store.runProposalAction(id, "request-changes", body, null); return r.ok ? 200 : r.status; };
    assert.equal(await status(p.id, {}), 400);
    assert.equal(await status("nope", { feedback: "x" }), 404);
    await store.dismissProposal(p.id);
    assert.equal(await status(p.id, { feedback: "x" }), 409);
  });
});
