// Suggested tasks against a throwaway database: agent proposals accepted end to end (the agent's
// task, with the agent's connectors), proposals left by the removed per-repo scans still decidable,
// accept (backlog / start, with edits, repo defaults applied), dismiss with a reason, bulk, the MCP
// tools — and the removed per-repo settings: refused by the repository tools, never returned, no
// scan tool, no connectors inherited from a repo, and leftover scans closed.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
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

before(async () => {
  store = await import("../task-suggestions-store");
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.taskProposal.deleteMany({});
  await prisma.agent.deleteMany({});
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

async function seedProposal(title = "Fix XSS in comment renderer") {
  return prisma.taskProposal.create({
    data: { repoUrl: API, repoKey: "github.com/acme/api", repoAlias: "api", title, description: `Do it: ${title}.`, rationale: "Security", size: "m", category: "security" },
  });
}

describe("accept and dismiss", () => {
  it("accept queues a task with the repo's defaults; twice is a conflict (a proposal from the old per-repo scans)", async () => {
    await saveRepo(API, { defaultPriority: "high", defaultLabels: ["backend"] });
    const p = await seedProposal();
    const r = await store.acceptProposal(p.id);
    assert.ok(r.ok, JSON.stringify(r));
    const task = await prisma.task.findUnique({ where: { id: r.value.task.id }, include: { repos: true } });
    assert.equal(task.isEnabled, true);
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

  it("start: false parks the task in the backlog", async () => {
    await saveRepo(API);
    const p = await seedProposal();
    const r = await store.acceptProposal(p.id, { start: false });
    assert.ok(r.ok);
    assert.equal((await prisma.task.findUnique({ where: { id: r.value.task.id } })).isEnabled, false);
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

  it("dismiss keeps the reason", async () => {
    await saveRepo(API);
    const p = await seedProposal("Upgrade React to v19");
    const r = await store.dismissProposal(p.id, { reason: "  Blocked on   design system " });
    assert.ok(r.ok);
    assert.equal(r.value.status, "dismissed");
    assert.equal(r.value.dismissReason, "Blocked on design system");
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


describe("agent proposals end to end", () => {
  it("an agent's proposal is listed, accepted as the agent's task, or dismissed", async () => {
    await saveRepo(API);
    const agent = await prisma.agent.create({
      data: { name: "Deps bot", goal: "Keep dependencies current", repos: JSON.stringify([{ url: API, alias: "api" }]), connectors: JSON.stringify(["notion"]) },
    });
    const mk = (title: string) => prisma.taskProposal.create({
      data: { agentId: agent.id, repoUrl: API, repoKey: "github.com/acme/api", repoAlias: "api", title, description: `Do: ${title}.`, rationale: "Old version" },
    });
    const a = await mk("Upgrade lodash");
    const b = await mk("Upgrade react");

    const listed = await store.listProposals({ agentId: agent.id });
    assert.ok(listed.ok);
    assert.equal(listed.value.proposals.length, 2);
    assert.equal(listed.value.proposals[0]!.agentId, agent.id);
    assert.equal("repos" in listed.value, false); // no per-repo scan status any more

    const acc = await store.acceptProposal(a.id, { start: true });
    assert.ok(acc.ok, JSON.stringify(acc));
    const task = await prisma.task.findUnique({ where: { id: acc.value.task.id } });
    assert.equal(task.agentId, agent.id);
    assert.equal(task.connectors, null); // connectors are switched off (CONNECTORS_ENABLED)
    assert.match(task.context, /Suggested by an agent/);

    const dis = await store.dismissProposal(b.id, { reason: "later" });
    assert.ok(dis.ok);
    assert.equal(dis.value.status, "dismissed");
  });
});

describe("removed per-repo settings", () => {
  it("add_repository and update_repository refuse them; list_repositories doesn't return them", async () => {
    for (const [key, value] of [["defaultConnectors", ["gmail"]], ["suggestionsEnabled", true], ["suggestionsSchedule", "0 6 * * 1"], ["suggestionsMaxProposals", 3]] as const) {
      const add = await call("add_repository", { url: WEB, [key]: value });
      assert.ok(add.isError, `add_repository accepted ${key}`);
      assert.match(add.text, new RegExp(`'${key}' isn't a repository setting`));
    }
    await saveRepo(API);
    const upd = await call("update_repository", { url: API, suggestionsEnabled: false });
    assert.ok(upd.isError);
    const list = await call("list_repositories", {});
    const repo = (list.data.repositories ?? list.data).find((r: { url: string }) => r.url === API);
    for (const key of ["defaultConnectors", "suggestionsEnabled", "suggestionsSchedule", "suggestionsMaxProposals", "suggestionsEnabledAt"]) {
      assert.equal(key in repo, false, `${key} still returned`);
    }
  });

  it("a stored preset that still has them loads, saves, and gives new tasks no repo connectors", async () => {
    await prisma.setting.create({
      data: { key: "saved_repo_presets", value: JSON.stringify([{ url: API, alias: "api", defaultPriority: "high", defaultConnectors: ["gmail"], suggestionsEnabled: true, suggestionsSchedule: "0 7 * * 2" }]) },
    });
    const { getSavedRepos } = await import("../repos");
    const [repo] = await getSavedRepos();
    assert.equal(repo!.defaultPriority, "high");
    assert.equal("defaultConnectors" in repo!, false);
    assert.equal("suggestionsEnabled" in repo!, false);
    const upd = await call("update_repository", { url: API, defaultPriority: "low" });
    assert.ok(!upd.isError, upd.text);
    const stored = (await prisma.setting.findUnique({ where: { key: "saved_repo_presets" } })).value;
    assert.doesNotMatch(stored, /defaultConnectors|suggestions/);
    assert.match(stored, /"defaultPriority":"low"/);

    const { createTaskFromInput } = await import("../task-actions");
    const created = await createTaskFromInput({ title: "t", description: "d", repos: [{ url: API, alias: "api" }] });
    assert.ok(created.ok, JSON.stringify(created));
    const task = await prisma.task.findUnique({ where: { id: created.value.id } });
    assert.equal(task.connectors, null);
  });

  it("there is no scan tool, and the migration closes leftover scans and cancels their queued tasks", async () => {
    const scan = await call("scan_repository_for_tasks", { repoUrl: API });
    assert.ok(scan.isError);
    const t = await prisma.task.create({ data: { title: "Suggest tasks: api", description: "scan", labels: JSON.stringify(["suggestion-scan"]) } });
    const done = await prisma.task.create({ data: { title: "Suggest tasks: web", description: "scan", status: "completed" } });
    const s = await prisma.suggestionScan.create({ data: { repoUrl: API, repoKey: "github.com/acme/api", repoAlias: "api", taskId: t.id } });
    const finished = await prisma.suggestionScan.create({ data: { repoUrl: WEB, repoKey: "github.com/acme/web", repoAlias: "web", taskId: done.id, status: "completed" } });
    const old = await prisma.taskProposal.create({ data: { scanId: s.id, repoUrl: API, repoKey: "github.com/acme/api", repoAlias: "api", title: "Old scan idea", description: "x", rationale: "y" } });
    // Re-run the migration against this data (the temp DB applied it while empty).
    const sql = fs.readFileSync(path.resolve(__dirname, "../../../prisma/migrations/20261222150000_remove_repo_settings/migration.sql"), "utf8");
    const raw = new Database(tmp.dbPath);
    raw.exec(sql);
    raw.close();
    assert.equal((await prisma.suggestionScan.findUnique({ where: { id: finished.id } })).status, "completed");
    assert.equal((await prisma.task.findUnique({ where: { id: done.id } })).status, "completed");
    assert.match((await prisma.taskLog.findFirst({ where: { taskId: t.id } })).content, /suggestion scans were removed/);
    assert.equal((await prisma.suggestionScan.findUnique({ where: { id: s.id } })).status, "failed");
    assert.equal((await prisma.task.findUnique({ where: { id: t.id } })).status, "killed");
    // Its proposal stays decidable.
    const listed = await store.listProposals();
    assert.ok(listed.ok);
    assert.ok(listed.value.proposals.some((p) => p.id === old.id && p.scanId === s.id));
    assert.ok((await store.dismissProposal(old.id)).ok);
  });
});

describe("MCP tools", () => {
  it("list, accept and dismiss", async () => {
    await saveRepo(API);
    const a = await seedProposal("Alpha fix");
    const b = await seedProposal("Beta docs");

    const list = await call("list_task_proposals", {});
    assert.ok(!list.isError, list.text);
    assert.equal(list.data.proposals.length, 2);
    assert.equal(list.data.repos, undefined);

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
  });
});
