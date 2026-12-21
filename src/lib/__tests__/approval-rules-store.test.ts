// Approval rules against a throwaway database: repository-scoped rules are refused everywhere
// (service, MCP, list filter), global and agent rules still work, and the one-time conversion of
// stored repository rules (agent + global rules, a notice, allow rules dropped) runs before any
// rule is read — with pending requests those rules raised still decidable and the log intact.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-approval-rules-");

type Store = typeof import("../approval-rules-store");
let store: Store;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

const API = "https://github.com/acme/api.git";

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
  store = await import("../approval-rules-store");
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.approvalRequest.deleteMany({});
  await prisma.approvalRule.deleteMany({});
  await prisma.taskLog.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.agent.deleteMany({});
  await prisma.setting.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("repository scope is gone", () => {
  it("create refuses scope repository and repoUrl; list refuses the repository filter", async () => {
    const a = await store.createApprovalRule({ scope: "repository", repoUrl: API, action: "public_post" });
    assert.ok(!a.ok && a.status === 400 && /Repository-scoped rules were removed/.test(a.message));
    const b = await store.createApprovalRule({ repoUrl: API, action: "public_post" });
    assert.ok(!b.ok && b.status === 400);
    assert.equal((await store.listApprovalRules({ scope: "repository" })).ok, false);
    assert.equal((await store.listApprovalRules({ repoUrl: API })).ok, false);

    const mcp = await call("create_approval_rule", { scope: "repository", repoUrl: API, action: "public_post" });
    assert.ok(mcp.isError);
    assert.equal(await prisma.approvalRule.count({}), 0);
  });

  it("global and agent rules are created, listed, updated and deleted; resolution is agent > global", async () => {
    const agent = await prisma.agent.create({ data: { name: "Bot", goal: "g" } });
    const g = await store.createApprovalRule({ action: "public_post" });
    assert.ok(g.ok);
    const ag = await store.createApprovalRule({ scope: "agent", agentId: agent.id, action: "public_post", effect: "allow" });
    assert.ok(ag.ok, JSON.stringify(ag));
    assert.equal("repoUrl" in ag.value, false);
    const listed = await store.listApprovalRules();
    assert.ok(listed.ok);
    assert.deepEqual(listed.value.map((r) => r.scope), ["global", "agent"]);

    const { evaluateRules } = await import("../approval-rules");
    const forAgent = await store.loadRulesForTask(store.taskRuleScope({ agentId: agent.id }));
    assert.equal(evaluateRules(forAgent, { agentId: agent.id }, { action: "public_post" }).required, false);
    const forOthers = await store.loadRulesForTask(store.taskRuleScope({ agentId: null }));
    assert.equal(evaluateRules(forOthers, { agentId: null }, { action: "public_post" }).required, true);

    const upd = await call("update_approval_rule", { id: ag.value.id, enabled: false });
    assert.ok(!upd.isError, upd.text);
    assert.equal(upd.data.enabled, false);
    const del = await call("delete_approval_rule", { id: g.value.id });
    assert.ok(!del.isError, del.text);
    assert.equal(await prisma.approvalRule.count({}), 1);
  });
});

describe("converting stored repository rules", () => {
  it("converts require rules to agent + global rules before any read, drops allow rules, and logs it", async () => {
    const agent = await prisma.agent.create({ data: { name: "Release bot", goal: "g", repos: JSON.stringify([{ url: "git@github.com:acme/api.git", alias: "api" }]) } });
    const other = await prisma.agent.create({ data: { name: "Elsewhere", goal: "g", repos: JSON.stringify([{ url: "https://github.com/acme/web.git", alias: "web" }]) } });
    const req = await prisma.approvalRule.create({ data: { scope: "repository", scopeKey: "github.com/acme/api", repoUrl: API, action: "push_protected_branch", config: JSON.stringify({ branches: ["main"] }), note: "freeze" } });
    await prisma.approvalRule.create({ data: { scope: "repository", scopeKey: "github.com/acme/api", repoUrl: API, action: "cost_over", effect: "allow", config: "{}" } });

    // A request one of those rules raised, still waiting.
    const task = await prisma.task.create({ data: { title: "Ship it", description: "d", status: "awaiting_approval", repos: { create: [{ url: API, alias: "api" }] } } });
    const pending = await prisma.approvalRequest.create({
      data: { taskId: task.id, taskTitle: task.title, repoUrls: JSON.stringify([API]), action: "push_protected_branch", phase: "before_push", title: "Push to main", reason: "Repository rule (api): pushing to main needs approval", ruleIds: JSON.stringify([req.id]), payload: "{}", fingerprint: "push:main" },
    });

    // The worker's gate read converts first: no repository rule left, protection kept.
    const rules = await store.loadRulesForTask(store.taskRuleScope({ agentId: null }));
    assert.equal(await prisma.approvalRule.count({ where: { scope: { in: ["repository", "repository_converting"] } } }), 0);
    const { evaluateRules } = await import("../approval-rules");
    assert.equal(evaluateRules(rules, { agentId: null }, { action: "push_protected_branch", branch: "main" }).required, true);

    const all = await prisma.approvalRule.findMany({ orderBy: { scope: "asc" } });
    assert.deepEqual(all.map((r: { scope: string; agentId: string | null }) => `${r.scope}:${r.agentId ?? ""}`).sort(), [`agent:${agent.id}`, "global:"]);
    assert.ok(all.every((r: { action: string; effect: string; note: string }) => r.action === "push_protected_branch" && r.effect === "require" && /Original note: freeze/.test(r.note)));
    assert.equal(all.some((r: { agentId: string | null }) => r.agentId === other.id), false);

    // Running it again changes nothing.
    await store.listApprovalRules();
    assert.equal(await prisma.approvalRule.count({}), 2);

    // The one-time notice.
    const { getRepoRuleConversionNotice, dismissRepoRuleConversionNotice } = await import("../repo-settings-removal-runtime");
    const notice = await getRepoRuleConversionNotice();
    assert.ok(notice);
    assert.ok(notice.lines.some((l) => /converted: agent rule on Release bot; a global rule/.test(l)));
    assert.ok(notice.lines.some((l) => /dropped: an allow rule/.test(l)));
    await dismissRepoRuleConversionNotice();
    assert.equal(await getRepoRuleConversionNotice(), null);

    // The pending request is still decidable, and the audit log keeps it.
    const { decideApprovalRequest } = await import("../task-actions");
    const decided = await decideApprovalRequest(pending.id, "approve", "ok", { via: "Inbox" });
    assert.ok(decided.ok, JSON.stringify(decided));
    const log = await store.listApprovalRequests({ repoUrl: "git@github.com:acme/api.git" });
    assert.ok(log.ok);
    assert.equal(log.value[0]!.id, pending.id);
    assert.equal(log.value[0]!.status, "approved");
    assert.match(log.value[0]!.reason, /Repository rule/);
  });
});
