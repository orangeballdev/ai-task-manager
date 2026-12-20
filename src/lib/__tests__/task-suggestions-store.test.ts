// Suggested tasks against a throwaway database: per-repo opt-in through the repository service,
// the worker's scan cycle (only opted-in, due repos; never two at once), the read-only scan task
// with the repo's budget defaults, server-side de-duplication when a scan finishes, accept
// (backlog / start, with edits, repo defaults applied), dismiss with a reason, bulk, and the MCP tools.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-task-suggestions-");

type Store = typeof import("../task-suggestions-store");
let store: Store;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

const API = "https://github.com/acme/api.git";
const WEB = "https://github.com/acme/web.git";
const DAY = 86_400_000;
/** Far enough ahead that a weekly schedule is due whatever weekday the test runs on. */
const inTwoWeeks = () => new Date(Date.now() + 14 * DAY);

async function saveRepo(url: string, extra: Record<string, unknown> = {}) {
  const { addRepository } = await import("../repo-service");
  const r = await addRepository({ url, defaultTeamId: null, ...extra });
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
}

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

/** Finish a scan's task as the worker would, with some usage. */
async function completeScanTask(taskId: string, status = "completed") {
  await prisma.task.update({
    where: { id: taskId },
    data: { status, inputTokens: 1000, cacheReadTokens: 500, outputTokens: 200, estimatedCost: 0.12 },
  });
}

const file = (entries: Record<string, unknown>[]) => () => JSON.stringify(entries);

before(async () => {
  store = await import("../task-suggestions-store");
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.taskProposal.deleteMany({});
  await prisma.suggestionScan.deleteMany({});
  await prisma.taskLog.deleteMany({});
  await prisma.taskRepo.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.setting.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("per-repo opt-in", () => {
  it("is off by default and set through update_repository, with validation", async () => {
    const saved = await saveRepo(API);
    assert.equal(saved.suggestionsEnabled, false);
    assert.equal(saved.suggestionsSchedule, null);
    assert.equal(saved.suggestionsMaxProposals, null);

    const bad = await call("update_repository", { url: API, suggestionsSchedule: "every monday" });
    assert.ok(bad.isError);
    assert.match(bad.text, /cron/);
    const badCap = await call("update_repository", { url: API, suggestionsMaxProposals: 50 });
    assert.ok(badCap.isError);

    const ok = await call("update_repository", { url: API, suggestionsEnabled: true, suggestionsSchedule: "0 7 * * 2", suggestionsMaxProposals: 3 });
    assert.ok(!ok.isError, ok.text);
    const list = await call("list_repositories", {});
    const repo = (list.data.repositories ?? list.data).find((r: { url: string }) => r.url === API);
    assert.equal(repo.suggestionsEnabled, true);
    assert.equal(repo.suggestionsSchedule, "0 7 * * 2");
    assert.equal(repo.suggestionsMaxProposals, 3);
    // The internal stamp isn't part of the public shape.
    assert.equal("suggestionsEnabledAt" in repo, false);
  });
});

describe("scan cycle", () => {
  it("starts a scheduled scan only for opted-in repos that are due, and never two at once", async () => {
    await saveRepo(API, { suggestionsEnabled: true, defaultCostBudget: 1.5, defaultTokenBudget: 200000 });
    await saveRepo(WEB);

    // Opting in doesn't fire at once.
    assert.deepEqual((await store.runSuggestionScanCycle(new Date())).started, []);

    const r = await store.runSuggestionScanCycle(inTwoWeeks());
    assert.deepEqual(r.started, ["api"]);
    const scans = await prisma.suggestionScan.findMany({});
    assert.equal(scans.length, 1);
    assert.equal(scans[0].trigger, "schedule");

    const task = await prisma.task.findUnique({ where: { id: scans[0].taskId }, include: { repos: true } });
    assert.equal(task.outputType, "result"); // read-only: never commits or pushes
    assert.equal(task.workload, "coding");
    assert.equal(task.costBudget, 1.5); // the repo's budget defaults apply
    assert.equal(task.tokenBudget, 200000);
    assert.equal(task.teamId, null);
    assert.equal(task.allowSubtasks, false);
    assert.match(task.labels, /suggestion-scan/);
    assert.equal(task.repos[0].url, API);

    // Still in flight: no second scan.
    assert.deepEqual((await store.runSuggestionScanCycle(inTwoWeeks())).started, []);
    const manual = await store.startSuggestionScan(API);
    assert.ok(!manual.ok && manual.status === 409);
  });

  it("passes open tasks and earlier proposals to the agent", async () => {
    await saveRepo(API, { suggestionsEnabled: true });
    await prisma.task.create({ data: { title: "Upgrade lodash to 4.17.21", description: "d", repos: { create: [{ url: "git@github.com:acme/api.git", alias: "api" }] } } });
    await prisma.task.create({ data: { title: "Unrelated web work", description: "d", repos: { create: [{ url: WEB, alias: "web" }] } } });
    await prisma.taskProposal.create({ data: { repoUrl: API, repoKey: "github.com/acme/api", repoAlias: "api", title: "Rewrite README", description: "x", rationale: "y", status: "dismissed", dismissReason: "We're replacing it", decidedAt: new Date() } });
    const started = await store.startSuggestionScan(API);
    assert.ok(started.ok, JSON.stringify(started));
    const task = await prisma.task.findUnique({ where: { id: started.value.task.id } });
    assert.match(task.context, /Upgrade lodash to 4\.17\.21 \(already a task\)/);
    assert.match(task.context, /Rewrite README .*the user said: "We're replacing it"/);
    assert.doesNotMatch(task.context, /Unrelated web work/);
  });
});

describe("finishing a scan", () => {
  it("de-duplicates the agent's proposals, caps them and records the cost", async () => {
    await saveRepo(API, { suggestionsEnabled: true, suggestionsMaxProposals: 2 });
    await prisma.task.create({ data: { title: "Upgrade lodash to 4.17.21", description: "d", repos: { create: [{ url: API, alias: "api" }] } } });
    await prisma.taskProposal.create({ data: { repoUrl: API, repoKey: "github.com/acme/api", repoAlias: "api", title: "Rewrite the README setup section", description: "x", rationale: "y", status: "dismissed", decidedAt: new Date() } });
    const started = await store.startSuggestionScan(API);
    assert.ok(started.ok);
    // Not finished yet: nothing happens.
    assert.equal(await store.finalizeSuggestionScan(started.value.scan.id, { readFile: file([]) }), null);
    await completeScanTask(started.value.task.id);

    const scan = await store.finalizeSuggestionScan(started.value.scan.id, {
      readFile: file([
        { title: "Upgrade lodash to 4.17.21", description: "Bump lodash.", rationale: "CVE", size: "s", category: "dependencies" },
        { title: "Rewrite README setup section", description: "Docs.", rationale: "old", size: "s", category: "docs" },
        { title: "Fix XSS in comment renderer", description: "Escape HTML in src/comments.tsx.", rationale: "Security", size: "m", category: "security" },
        { title: "Fix XSS in the comment renderer", description: "Same.", rationale: "dup", size: "m", category: "security" },
        { title: "Remove unused helpers in utils", description: "Delete dead code.", rationale: "Cleanup", size: "xs", category: "dead_code" },
        { title: "Add tests for billing parser", description: "Tests.", rationale: "Coverage", size: "s", category: "tests" },
      ]),
    });
    assert.ok(scan);
    assert.equal(scan.status, "completed");
    assert.equal(scan.proposalCount, 2);
    assert.equal(scan.duplicateCount, 3);
    assert.equal(scan.inputTokens, 1500);
    assert.equal(scan.outputTokens, 200);
    assert.equal(scan.estimatedCost, 0.12);

    const pending = await store.listProposals();
    assert.ok(pending.ok);
    assert.deepEqual(pending.value.proposals.map((p) => p.title).sort(), ["Fix XSS in comment renderer", "Remove unused helpers in utils"]);
    assert.equal(pending.value.pendingCount, 2);
    assert.equal(await store.countPendingProposals(), 2);
    // The scan task itself goes to Done, not In Review.
    assert.equal((await prisma.task.findUnique({ where: { id: started.value.task.id } })).reviewStatus, "done");
    // Finishing twice does nothing.
    assert.equal(await store.finalizeSuggestionScan(started.value.scan.id, { readFile: file([]) }), null);
  });

  it("marks the scan failed when the task failed or no file was written", async () => {
    await saveRepo(API);
    const a = await store.startSuggestionScan(API);
    assert.ok(a.ok);
    await completeScanTask(a.value.task.id, "failed");
    assert.equal((await store.finalizeSuggestionScan(a.value.scan.id))?.status, "failed");

    const b = await store.startSuggestionScan(API);
    assert.ok(b.ok);
    await completeScanTask(b.value.task.id);
    const scan = await store.finalizeSuggestionScan(b.value.scan.id, { readFile: () => null });
    assert.equal(scan?.status, "failed");
    assert.match(scan?.error ?? "", /didn't write/);
  });

  it("the worker cycle finishes ended scans", async () => {
    await saveRepo(API);
    const a = await store.startSuggestionScan(API);
    assert.ok(a.ok);
    await completeScanTask(a.value.task.id, "killed");
    const r = await store.runSuggestionScanCycle(new Date());
    assert.equal(r.finalized, 1);
    assert.equal((await prisma.suggestionScan.findUnique({ where: { id: a.value.scan.id } })).status, "failed");
  });
});

async function seedProposal(title = "Fix XSS in comment renderer") {
  return prisma.taskProposal.create({
    data: { repoUrl: API, repoKey: "github.com/acme/api", repoAlias: "api", title, description: `Do it: ${title}.`, rationale: "Security", size: "m", category: "security" },
  });
}

describe("accept and dismiss", () => {
  it("accept creates a disabled backlog task with the repo's defaults; twice is a conflict", async () => {
    await saveRepo(API, { defaultPriority: "high", defaultLabels: ["backend"] });
    const p = await seedProposal();
    const r = await store.acceptProposal(p.id);
    assert.ok(r.ok, JSON.stringify(r));
    const task = await prisma.task.findUnique({ where: { id: r.value.task.id }, include: { repos: true } });
    assert.equal(task.isEnabled, false);
    assert.equal(task.status, "pending");
    assert.equal(task.priority, "high");
    assert.match(task.labels, /backend/);
    assert.equal(task.title, "Fix XSS in comment renderer");
    assert.match(task.context, /Why it's worth doing: Security/);
    assert.equal(task.repos[0].url, API);
    assert.equal(r.value.proposal.status, "accepted");
    assert.equal(r.value.proposal.taskId, task.id);

    const again = await store.acceptProposal(p.id);
    assert.ok(!again.ok && again.status === 409);
  });

  it("accept & start queues the task, with the user's edits", async () => {
    await saveRepo(API);
    const p = await seedProposal();
    const r = await store.acceptProposal(p.id, { start: true, title: "Escape comment HTML", description: "Escape it properly." });
    assert.ok(r.ok);
    const task = await prisma.task.findUnique({ where: { id: r.value.task.id } });
    assert.equal(task.isEnabled, true);
    assert.equal(task.title, "Escape comment HTML");
    assert.equal(task.description, "Escape it properly.");
    assert.equal(r.value.proposal.title, "Escape comment HTML");
  });

  it("dismiss keeps the reason and blocks look-alikes in the next scan", async () => {
    await saveRepo(API);
    const p = await seedProposal("Upgrade React to v19");
    const r = await store.dismissProposal(p.id, { reason: "  Blocked on   design system " });
    assert.ok(r.ok);
    assert.equal(r.value.status, "dismissed");
    assert.equal(r.value.dismissReason, "Blocked on design system");

    const started = await store.startSuggestionScan(API);
    assert.ok(started.ok);
    await completeScanTask(started.value.task.id);
    const scan = await store.finalizeSuggestionScan(started.value.scan.id, {
      readFile: file([{ title: "Upgrade React to v19", description: "Bump React.", rationale: "New", size: "l", category: "dependencies" }]),
    });
    assert.equal(scan?.proposalCount, 0);
    assert.equal(scan?.duplicateCount, 1);
  });

  it("bulk dismiss and accept report per-id results", async () => {
    await saveRepo(API);
    const a = await seedProposal("Alpha fix");
    const b = await seedProposal("Beta docs");
    const r = await store.bulkProposalAction({ ids: [a.id, b.id, "missing"], action: "dismiss", reason: "Not now" });
    assert.ok(r.ok);
    assert.deepEqual(r.value.results.map((x) => x.ok), [true, true, false]);
    const c = await seedProposal("Gamma tests");
    const acc = await store.bulkProposalAction({ ids: [c.id], action: "accept" });
    assert.ok(acc.ok && acc.value.results[0]!.ok && acc.value.results[0]!.taskId);
    assert.equal((await store.bulkProposalAction({ ids: [], action: "accept" })).ok, false);
  });
});

describe("MCP tools", () => {
  it("list, accept, dismiss and scan", async () => {
    await saveRepo(API);
    const a = await seedProposal("Alpha fix");
    const b = await seedProposal("Beta docs");

    const list = await call("list_task_proposals", {});
    assert.ok(!list.isError, list.text);
    assert.equal(list.data.proposals.length, 2);
    assert.equal(list.data.repos[0].url, API);

    const acc = await call("accept_task_proposal", { id: a.id, start: true });
    assert.ok(!acc.isError, acc.text);
    assert.equal(acc.data.accepted, true);
    assert.ok(acc.data.task.id);

    const dis = await call("dismiss_task_proposal", { id: b.id, reason: "No" });
    assert.ok(!dis.isError, dis.text);
    assert.equal(dis.data.proposal.dismissReason, "No");

    const missing = await call("accept_task_proposal", { id: "nope" });
    assert.ok(missing.isError);
    assert.match(missing.text, /list_task_proposals/);

    const scan = await call("scan_repository_for_tasks", { repoUrl: "git@github.com:acme/api.git" });
    assert.ok(!scan.isError, scan.text);
    assert.equal(scan.data.scan.trigger, "manual");
    const unknown = await call("scan_repository_for_tasks", { repoUrl: "https://github.com/acme/nope.git" });
    assert.ok(unknown.isError);
  });
});
