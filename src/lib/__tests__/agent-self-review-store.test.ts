// Agents learning from feedback, against a throwaway database: the user's review decisions reach
// the cycle summary, the weekly self-review (skipped without feedback or budget, otherwise one
// model call whose usage counts toward the agent's budgets), approving / editing / rejecting
// suggestions (Inbox included), stale suggestions, instruction versions and restore, the agent-run
// guard on the MCP tools, and the day-based memory expiry migration (which deletes nothing).
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";
import type { CycleDeps } from "../agents-store";
import type { ReviewCall } from "../agent-self-review-store";

const tmp = createTempDatabase("ctm-self-review-");

let store: typeof import("../agents-store");
let review: typeof import("../agent-self-review-store");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

const API = "https://github.com/acme/api.git";
const INSTRUCTIONS = "Write one section per endpoint.\nNever push to main.\nKeep examples short.";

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

async function newAgent(extra: Record<string, unknown> = {}) {
  const r = await store.createAgent({ name: "Docs keeper", goal: "Document every endpoint", repos: [API], instructions: INSTRUCTIONS, ...extra }, null, undefined, "user-1");
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}

async function agentTask(agentId: string, title: string, extra: Record<string, unknown> = {}) {
  return prisma.task.create({ data: { title, description: "x", status: "completed", reviewStatus: "in_review", agentId, ...extra } });
}

/** A model call that answers `reply` and records how often it was called. */
function fakeCall(reply: unknown, usage = { inputTokens: 3000, outputTokens: 400, cost: 0.05 }) {
  const calls: string[] = [];
  const fn: ReviewCall = async (prompt) => {
    calls.push(prompt);
    return { text: typeof reply === "string" ? reply : JSON.stringify(reply), model: "strong-model", ...usage };
  };
  return { fn, calls };
}

/** Three pieces of user feedback asking for tables. */
async function seedFeedback(agentId: string) {
  const t1 = await agentTask(agentId, "Document /users");
  const t2 = await agentTask(agentId, "Document /items");
  await review.recordAgentFeedback(t1.id, "changes_requested", "user", "Use the table format for parameters.");
  await review.recordAgentFeedback(t2.id, "changes_requested", "user", "Parameters belong in a table.");
  await prisma.taskProposal.create({ data: { agentId, repoUrl: API, repoKey: "api", repoAlias: "api", title: "Rewrite the README", description: "x", rationale: "x", status: "dismissed", dismissReason: "Wrong topic", decidedAt: new Date() } });
  return { t1, t2 };
}

const TABLES = "Write one section per endpoint, with parameters in a table.\nNever push to main.\nKeep examples short.";

before(async () => {
  store = await import("../agents-store");
  review = await import("../agent-self-review-store");
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  for (const m of ["agentSuggestion", "agentReview", "agentFeedback", "agentInstructionVersion", "agentMemoryNote", "agentCycle", "taskProposal", "taskLog", "taskRepo", "task", "agent"]) {
    await prisma[m].deleteMany({});
  }
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("feedback reaches the cycle summary", () => {
  it("shows user approvals, automatic dones, change requests, comments and merged PRs", async () => {
    const a = await newAgent();
    const approved = await agentTask(a.id, "Document /users", { reviewStatus: "done", changeRequestCount: 1 });
    await review.recordAgentFeedback(approved.id, "changes_requested", "user", "Use the table format.");
    await review.recordAgentFeedback(approved.id, "approved", "user", null);
    const auto = await agentTask(a.id, "Document /items", { reviewStatus: "done" });
    await review.recordAgentFeedback(auto.id, "approved", "auto");
    await agentTask(a.id, "Document /orders", { reviewStatus: "done", prUrls: JSON.stringify({ api: { url: "https://example.com/pr/1", number: 1, merged: true } }) });
    // Feedback on tasks without an agent is ignored (and never throws).
    const loose = await prisma.task.create({ data: { title: "loose", description: "x" } });
    await review.recordAgentFeedback(loose.id, "approved", "user");
    await review.recordAgentFeedback("missing", "approved", "user");
    assert.equal(await prisma.agentFeedback.count(), 3);

    await store.wakeAgent(a.id);
    const triage: CycleDeps["triage"] = async () => ({ text: JSON.stringify({ work: false, reason: "Nothing to do." }), model: "fast", inputTokens: 10, outputTokens: 5, cost: 0 });
    await store.runAgentCycleTick(new Date(), { triage, readActions: () => null, review: fakeCall({ summary: "", suggestions: [] }).fn });
    const cycle = await prisma.agentCycle.findFirst({ where: { agentId: a.id } });
    const s: string = cycle.inputSummary;
    assert.match(s, /Document \/users \(completed, approved by the user, changes requested 1×/);
    assert.match(s, /User's review comment: "Use the table format\."/);
    assert.match(s, /Document \/items \(completed, marked done automatically, not reviewed by the user/);
    assert.match(s, /Document \/orders \(completed, marked done, no approval recorded, PR merged/);
  });
});

describe("the self-review", () => {
  it("is skipped without a model call when there's too little feedback", async () => {
    const a = await newAgent();
    const { fn, calls } = fakeCall({ summary: "x", suggestions: [] });
    const r = await review.runSelfReview(a.id, { trigger: "manual", call: fn });
    assert.ok(r.ok);
    assert.equal(r.value.status, "skipped");
    assert.match(r.value.summary ?? "", /No new feedback/);
    assert.equal(calls.length, 0);
    assert.ok((await prisma.agent.findUnique({ where: { id: a.id } })).lastSelfReviewAt, "a skipped review still counts as this week's");
  });

  it("runs on feedback, records usage toward the budget, and proposes suggestions without applying them", async () => {
    const a = await newAgent();
    const { t1, t2 } = await seedFeedback(a.id);
    const { fn, calls } = fakeCall({
      summary: "The user wants parameter tables.",
      suggestions: [{ type: "instructions", title: "Use parameter tables", explanation: "Asked twice in reviews.", evidence: [`task:${t1.id}`, `task:${t2.id}`], instructions: TABLES }],
    });
    const r = await review.runSelfReview(a.id, { trigger: "manual", call: fn });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(calls.length, 1);
    assert.match(calls[0], /Use the table format for parameters/);
    assert.match(calls[0], /Wrong topic/);
    assert.equal(r.value.status, "completed");
    assert.equal(r.value.suggestions.length, 1);
    assert.equal(r.value.inputTokens, 3000);
    assert.equal(r.value.costUsd, 0.05);
    const spend = await store.agentSpend(a.id, new Date());
    assert.ok(spend.week.tokens >= 3400, `review tokens count toward the week (${spend.week.tokens})`);
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).instructions, INSTRUCTIONS, "nothing takes effect without approval");

    const overview = await review.getSelfReview(a.id);
    assert.ok(overview.ok);
    assert.equal(overview.value.pending.length, 1);
    assert.equal(overview.value.weekTokens, 3400);
    assert.equal(overview.value.reviews[0].status, "completed");
  });

  it("is skipped without a call when the week's budget can't cover it", async () => {
    const a = await newAgent({ budgets: { perWeekTokens: 500 } });
    await seedFeedback(a.id);
    const { fn, calls } = fakeCall({ summary: "x", suggestions: [] });
    const r = await review.runSelfReview(a.id, { trigger: "manual", call: fn });
    assert.ok(r.ok);
    assert.equal(r.value.status, "skipped");
    assert.match(r.value.summary ?? "", /tokens/);
    assert.equal(calls.length, 0);
  });

  it("runs weekly from the tick, and not when switched off", async () => {
    const a = await newAgent();
    await seedFeedback(a.id);
    const off = await newAgent({ name: "Quiet", selfReviewEnabled: false });
    await seedFeedback(off.id);
    const later = new Date(Date.now() + 8 * 86_400_000);
    const { fn, calls } = fakeCall({ summary: "Nothing to change.", suggestions: [] });
    const r = await review.selfReviewTick(later, { call: fn });
    assert.deepEqual(r.reviewed, ["Docs keeper"]);
    assert.equal(calls.length, 1);
    assert.deepEqual((await review.selfReviewTick(later, { call: fn })).reviewed, [], "not again the same week");
  });
});

describe("deciding suggestions", () => {
  async function suggest(agentId: string) {
    const { t1, t2 } = await seedFeedback(agentId);
    const { fn } = fakeCall({ summary: "s", suggestions: [{ type: "instructions", title: "Use parameter tables", explanation: "Asked twice.", evidence: [`task:${t1.id}`, `task:${t2.id}`], instructions: TABLES }] });
    const r = await review.runSelfReview(agentId, { call: fn });
    assert.ok(r.ok && r.value.suggestions.length === 1, JSON.stringify(r));
    return r.value.suggestions[0];
  }

  it("approving (edited) writes the instructions and records a version; restore brings the old text back", async () => {
    const a = await newAgent();
    const s = await suggest(a.id);
    const edited = `${TABLES}\nLink each section from the index.`;
    const d = await review.decideSuggestion(s.id, { decision: "approve", text: edited }, "user-1");
    assert.ok(d.ok, JSON.stringify(d));
    assert.equal(d.value.status, "approved");
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).instructions, edited);
    const versions = await review.listInstructionVersions(a.id);
    assert.ok(versions.ok);
    assert.deepEqual(versions.value.versions.map((v) => v.source), ["suggestion", "created"]);
    assert.equal(versions.value.versions[0].actor, "user-1");
    assert.equal((await review.decideSuggestion(s.id, { decision: "reject" }, "user-1") as { status: number }).status, 409, "decided once");

    const first = versions.value.versions[1];
    const restored = await review.restoreInstructionVersion(a.id, first.id, "user-1");
    assert.ok(restored.ok, JSON.stringify(restored));
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).instructions, INSTRUCTIONS);
    const after = await review.listInstructionVersions(a.id);
    assert.ok(after.ok);
    assert.equal(after.value.versions[0].source, "restore");
    assert.equal((await review.restoreInstructionVersion(a.id, first.id, "user-1") as { status: number }).status, 409, "already the current text");
  });

  it("a suggestion goes stale when the instructions change first, and the newer text is kept", async () => {
    const a = await newAgent();
    const s = await suggest(a.id);
    const r = await store.updateAgent(a.id, { instructions: "Hand-written rules." }, undefined, "user-1");
    assert.ok(r.ok);
    const overview = await review.getSelfReview(a.id);
    assert.ok(overview.ok);
    assert.equal(overview.value.pending.length, 0);
    assert.equal(overview.value.decided[0].status, "stale");
    const d = await review.decideSuggestion(s.id, { decision: "approve" }, "user-1");
    assert.equal(d.ok, false);
    assert.equal((d as { code: string }).code, "suggestion_stale");
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).instructions, "Hand-written rules.");
    assert.deepEqual((await review.listInstructionVersions(a.id)).ok && (await review.listInstructionVersions(a.id) as { value: { versions: { source: string }[] } }).value.versions.map((v) => v.source), ["edit", "created"]);
  });

  it("rejecting remembers the reason, and the same change isn't proposed again without new evidence", async () => {
    const a = await newAgent();
    const s = await suggest(a.id);
    const ev = s.evidence.map((e) => `${e.type}:${e.id}`);
    assert.ok((await review.decideSuggestion(s.id, { decision: "reject", reason: "We use lists on purpose." }, "user-1")).ok);
    await prisma.agent.update({ where: { id: a.id }, data: { lastSelfReviewAt: null } });
    const { fn } = fakeCall({ summary: "s", suggestions: [{ type: "instructions", title: "Use parameter tables", explanation: "Asked twice.", evidence: ev, instructions: TABLES }] });
    const again = await review.runSelfReview(a.id, { call: fn });
    assert.ok(again.ok);
    assert.equal(again.value.suggestions.length, 0);
    assert.match(again.value.summary ?? "", /rejected/);
  });

  it("shows in the Inbox with a diff, flags a loosened rule, and is decided there", async () => {
    const { listInbox, getInboxItem, decideInboxItem } = await import("../inbox-store");
    const a = await newAgent();
    const { t1, t2 } = await seedFeedback(a.id);
    const loosen = "Write one section per endpoint, with parameters in a table.\nKeep examples short.";
    const { fn } = fakeCall({ summary: "s", suggestions: [{ type: "instructions", title: "Simplify", explanation: "x", evidence: [`task:${t1.id}`, `task:${t2.id}`], instructions: loosen }] });
    const r = await review.runSelfReview(a.id, { call: fn });
    assert.ok(r.ok && r.value.suggestions[0].weakensRestriction, JSON.stringify(r));
    const id = `agent_suggestion:${r.value.suggestions[0].id}`;
    const listing = await listInbox({ type: "approval" });
    assert.ok(listing.ok);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const item: any = listing.value.items.find((i: { id: string }) => i.id === id);
    assert.ok(item, "listed as an approval");
    assert.match(JSON.stringify(item), /loosens a rule/);
    const detail = await getInboxItem(id);
    assert.ok(detail.ok);
    assert.match(JSON.stringify(detail.value), /- Never push to main\./);
    const d = await decideInboxItem({ id, decision: "reject", feedback: "Keep that rule." }, { userId: "user-1" });
    assert.ok(d.ok, JSON.stringify(d));
    const row = await prisma.agentSuggestion.findUnique({ where: { id: r.value.suggestions[0].id } });
    assert.equal(row.status, "rejected");
    assert.equal(row.rejectReason, "Keep that rule.");
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).instructions, INSTRUCTIONS);
  });

  /** A review whose reply is one notes change, on an agent with one learned note. */
  async function noteReview(agentExtra: Record<string, unknown>, noteText: string, change: (id: string) => Record<string, unknown>) {
    const a = await newAgent(agentExtra);
    const t = await agentTask(a.id, "Document /users");
    await review.recordAgentFeedback(t.id, "changes_requested", "user", "That note is outdated.");
    const note = await prisma.agentMemoryNote.create({ data: { agentId: a.id, kind: "learned", status: "active", text: noteText, lastUsedAt: new Date() } });
    const { fn } = fakeCall({ summary: "s", suggestions: [{ type: "notes", title: "Update the note", explanation: "The user said so.", evidence: [`task:${t.id}`], ...change(note.id) }] });
    const r = await review.runSelfReview(a.id, { call: fn });
    assert.ok(r.ok && r.value.suggestions.length === 1, JSON.stringify(r));
    return { a, r: r.value, s: r.value.suggestions[0], note: await prisma.agentMemoryNote.findUnique({ where: { id: note.id } }) };
  }

  it("applies a notes change by itself by default, and says so", async () => {
    const { a, r, s, note } = await noteReview({}, "Examples live in docs/examples.", (id) => ({ edit: [{ id, text: "Examples live in docs/samples." }] }));
    assert.equal(note.text, "Examples live in docs/samples.");
    assert.deepEqual([s.status, s.decidedBy], ["approved", "auto"]);
    assert.match(r.summary ?? "", /Applied to its notes: “Update the note”/);
    const overview = await review.getSelfReview(a.id);
    assert.ok(overview.ok);
    assert.deepEqual([overview.value.requireMemoryApproval, overview.value.pending.length, overview.value.decided.length], [false, 0, 1]);
  });

  it("a notes change that loosens a restriction still waits", async () => {
    const { s, note } = await noteReview({}, "Never edit generated files.", (id) => ({ remove: [id] }));
    assert.deepEqual([s.status, s.weakensRestriction], ["pending", true]);
    assert.equal(note?.text, "Never edit generated files.");
    const d = await review.decideSuggestion(s.id, { decision: "approve" }, "user-1");
    assert.ok(d.ok, JSON.stringify(d));
    assert.equal(await prisma.agentMemoryNote.findUnique({ where: { id: note.id } }), null);
  });

  it("a notes change that would pass the cap isn't applied and waits, with the reason", async () => {
    const { r, s, note } = await noteReview({ memoryCapTokens: 100 }, "Examples live in docs/examples.", (id) => ({ edit: [{ id, text: "e".repeat(480) }] }));
    assert.equal(s.status, "pending");
    assert.equal(note.text, "Examples live in docs/examples.");
    assert.match(r.summary ?? "", /Not applied: “Update the note” \(.*cap/);
  });

  it("with requireMemoryApproval, a notes suggestion waits and goes through the memory update", async () => {
    const a = await newAgent({ requireMemoryApproval: true });
    const t = await agentTask(a.id, "Document /users");
    await review.recordAgentFeedback(t.id, "changes_requested", "user", "That note is outdated: examples moved to docs/samples.");
    const note = await prisma.agentMemoryNote.create({ data: { agentId: a.id, kind: "learned", status: "active", text: "Examples live in docs/examples.", lastUsedAt: new Date() } });
    const { fn } = fakeCall({ summary: "s", suggestions: [{ type: "notes", title: "Update the examples path", explanation: "The user said so.", evidence: [`task:${t.id}`], edit: [{ id: note.id, text: "Examples live in docs/samples." }] }] });
    const r = await review.runSelfReview(a.id, { call: fn });
    assert.ok(r.ok && r.value.suggestions.length === 1, JSON.stringify(r));
    assert.equal(r.value.suggestions[0].status, "pending");
    assert.equal((await prisma.agentMemoryNote.findUnique({ where: { id: note.id } })).text, "Examples live in docs/examples.");
    const d = await review.decideSuggestion(r.value.suggestions[0].id, { decision: "approve" }, "user-1");
    assert.ok(d.ok, JSON.stringify(d));
    assert.equal((await prisma.agentMemoryNote.findUnique({ where: { id: note.id } })).text, "Examples live in docs/samples.");
  });
});

describe("REST-equivalent MCP tools and the agent-run guard", () => {
  async function runOf(agentId: string | null) {
    return prisma.task.create({ data: { title: "run", description: "x", status: "running", agentId } });
  }

  it("lets the user review, decide and restore; refuses agent runs", async () => {
    const a = await newAgent();
    const other = await newAgent({ name: "Other" });
    const { t1, t2 } = await seedFeedback(a.id);
    await prisma.agentSuggestion.create({ data: { agentId: a.id, kind: "instructions", title: "t", explanation: "e", evidence: JSON.stringify([{ type: "task", id: t1.id, title: "x" }, { type: "task", id: t2.id, title: "y" }]), beforeText: INSTRUCTIONS, afterText: TABLES } });
    const listed = await call("list_agent_reviews", { id: a.id });
    assert.equal(listed.isError, false, listed.text);
    assert.equal(listed.data.pending.length, 1);
    const sid = listed.data.pending[0].id;

    const ownRun = await runOf(a.id);
    const otherRun = await runOf(other.id);
    const plainRun = await runOf(null);
    assert.equal((await call("review_agent_now", { id: a.id }, { callerTaskId: ownRun.id })).isError, true, "an agent can't review itself");
    for (const run of [ownRun, otherRun, plainRun]) {
      const ctx = { callerTaskId: run.id };
      const d = await call("decide_agent_suggestion", { id: `agent_suggestion:${sid}`, decision: "approve" }, ctx);
      assert.equal(d.isError, true, d.text);
      assert.match(d.text, /refused/);
      const inbox = await call("decide_inbox_item", { id: `agent_suggestion:${sid}`, decision: "approve" }, ctx);
      assert.equal(inbox.isError, true, "not through the Inbox tools either");
      const versions = await call("list_agent_instruction_versions", { id: a.id }, ctx);
      assert.equal(versions.isError, false, "reading is fine");
      assert.equal((await call("restore_agent_instructions", { id: a.id, versionId: versions.data.versions[0].id }, ctx)).isError, true);
    }
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).instructions, INSTRUCTIONS);

    const ok = await call("decide_agent_suggestion", { id: sid, decision: "approve" });
    assert.equal(ok.isError, false, ok.text);
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).instructions, TABLES);
    const versions = await call("list_agent_instruction_versions", { id: a.id });
    const created = versions.data.versions.find((v: { source: string }) => v.source === "created");
    const restored = await call("restore_agent_instructions", { id: a.id, versionId: created.id });
    assert.equal(restored.isError, false, restored.text);
    assert.equal((await prisma.agent.findUnique({ where: { id: a.id } })).instructions, INSTRUCTIONS);
  });

  it("selfReviewEnabled and memoryExpiryDays through update_agent; the legacy field still works", async () => {
    const a = await newAgent();
    const r = await call("update_agent", { id: a.id, selfReviewEnabled: false, memoryExpiryDays: 30 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.agent.selfReviewEnabled, false);
    assert.equal(r.data.agent.memoryExpiryDays, 30);
    const legacy = await call("update_agent", { id: a.id, memoryExpiryCycles: 90 });
    assert.equal(legacy.isError, false, legacy.text);
    assert.ok(legacy.data.agent.memoryExpiryDays >= 90, "cycles convert to at least as many days");
  });
});

describe("the expiry migration", () => {
  it("converts cycles to at least 60 days, resets last use and deletes nothing", () => {
    const dir = path.resolve(__dirname, "../../../prisma/migrations");
    const target = "20261222210000_agent_self_review";
    const db = new Database(":memory:");
    const names = fs.readdirSync(dir).sort().filter((n) => fs.existsSync(path.join(dir, n, "migration.sql")));
    for (const n of names) {
      if (n >= target) break;
      db.exec(fs.readFileSync(path.join(dir, n, "migration.sql"), "utf8"));
    }
    const cols = (db.prepare(`PRAGMA table_info("Agent")`).all() as { name: string; notnull: number; dflt_value: unknown }[]);
    const now = new Date().toISOString();
    const required = cols.filter((c) => c.notnull && c.dflt_value === null).map((c) => c.name);
    const insertAgent = (id: string, cycles: number) => {
      const values: Record<string, unknown> = { id, name: id, goal: "g", memoryExpiryCycles: cycles, createdAt: now, updatedAt: now };
      for (const c of required) if (!(c in values)) values[c] = "";
      const keys = Object.keys(values);
      db.prepare(`INSERT INTO "Agent" (${keys.map((k) => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => values[k] as string | number));
    };
    insertAgent("a_short", 10);
    insertAgent("a_long", 100);
    const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
    const insertNote = db.prepare(`INSERT INTO "AgentMemoryNote" ("id","agentId","kind","status","text","lastUsedCycle","lastUsedAt","createdAt","updatedAt") VALUES (?,'a_short','learned',?,'old note',0,?,?,?)`);
    insertNote.run("n1", "active", old, old, old);
    insertNote.run("n2", "pending", old, old, old);

    for (const n of names.filter((x) => x >= target)) db.exec(fs.readFileSync(path.join(dir, n, "migration.sql"), "utf8"));

    const agents = db.prepare(`SELECT id, memoryExpiryDays, selfReviewEnabled FROM "Agent" ORDER BY id`).all() as { id: string; memoryExpiryDays: number; selfReviewEnabled: number }[];
    assert.deepEqual(agents.map((x) => [x.id, x.memoryExpiryDays]), [["a_long", 100], ["a_short", 60]]);
    assert.ok(agents.every((x) => x.selfReviewEnabled === 1));
    const note = db.prepare(`SELECT lastUsedAt FROM "AgentMemoryNote" WHERE id = 'n1'`).get() as { lastUsedAt: string };
    assert.ok(note, "the note survives the upgrade");
    assert.ok(Date.now() - new Date(`${note.lastUsedAt.replace(" ", "T")}${note.lastUsedAt.includes("Z") ? "" : "Z"}`).getTime() < 86_400_000, "its expiry clock restarts");
    // Later: notes save without approval by default, but one already waiting keeps waiting.
    assert.deepEqual(db.prepare(`SELECT DISTINCT requireMemoryApproval AS r FROM "Agent"`).all(), [{ r: 0 }]);
    assert.deepEqual(db.prepare(`SELECT status FROM "AgentMemoryNote" WHERE id = 'n2'`).get(), { status: "pending" });
    const versions = db.prepare(`SELECT id, agentId, source FROM "AgentInstructionVersion" ORDER BY id`).all();
    assert.deepEqual(versions, [{ id: "v1_a_long", agentId: "a_long", source: "upgrade" }, { id: "v1_a_short", agentId: "a_short", source: "upgrade" }]);
    db.close();
  });
});
