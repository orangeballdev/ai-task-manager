// The hard block end to end: an agent-side client → the localhost relay → real HTTP and stdio MCP
// servers, with approval rules and requests in a throwaway database.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createTempDatabase } from "./helpers/temp-db";
import type { McpServerConfig } from "../mcp-servers";

/* eslint-disable @typescript-eslint/no-explicit-any */
const tmp = createTempDatabase("ctm-mcp-gate-");
const TOOLS = [{ name: "get", annotations: { readOnlyHint: true } }, { name: "reply", annotations: { readOnlyHint: false } }];
let prisma: any;
let gates: typeof import("../approval-gates-runtime");
let relayMcpServers: typeof import("../mcp-relay-runtime").relayMcpServers;
let upstream: http.Server;
let url = "";
let made: any[] = [];
let auth: (string | undefined)[] = [];
let task: any;
let defaultRule: any;

const gateTask = () => ({ id: task.id, title: task.title, agentId: null, repos: [] });

async function client(server: McpServerConfig) {
  let id = 0;
  return async (method: string, params: unknown = {}) => {
    const res = await fetch(server.url!, {
      method: "POST",
      headers: { ...server.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    return (await res.json()) as any;
  };
}
const http1 = (): McpServerConfig => ({ name: "support", transport: "http", args: [], env: {}, url, headers: { Authorization: "Bearer real-secret" } });
const reply = { name: "reply", arguments: { ticketId: "t1", body: "Hello" } };
const text = (r: any) => r.result.content[0].text as string;

before(async () => {
  prisma = (await import("../db")).prisma;
  gates = await import("../approval-gates-runtime");
  ({ relayMcpServers } = await import("../mcp-relay-runtime"));
  defaultRule = await prisma.approvalRule.findUnique({ where: { id: "default_external_tool" } });
  upstream = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.method !== "POST") return void res.writeHead(204).end();
    auth.push(req.headers.authorization);
    const m = JSON.parse(body);
    if (m.id === undefined) return void res.writeHead(202).end();
    if (m.method === "tools/call") made.push(m.params);
    const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "up", version: "1" } }
      : m.method === "tools/list" ? { tools: TOOLS } : { content: [{ type: "text", text: "sent" }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(upstream.address() as any).port}/mcp`;
});

beforeEach(async () => {
  made = [];
  auth = [];
  await prisma.approvalRequest.deleteMany({});
  await prisma.approvalRule.deleteMany({});
  await prisma.approvalRule.create({ data: { action: "external_tool", config: "{}" } });
  task = await prisma.task.create({ data: { title: "Answer t1", description: "x", status: "running" } });
});

after(async () => {
  upstream.close();
  await prisma.$disconnect();
  tmp.cleanup();
});

describe("external tool gate", () => {
  it("is on by default after the migration", () => {
    assert.equal(defaultRule.scope, "global");
    assert.equal(defaultRule.effect, "require");
    assert.equal(defaultRule.enabled, true);
    assert.ok(defaultRule.createdAt instanceof Date && defaultRule.updatedAt instanceof Date);
  });

  it("blocks a change until that exact call is approved, then lets it through once", async () => {
    const run = await relayMcpServers(task.id, [http1()], { gate: gates.mcpToolGate(prisma, gateTask()) });
    assert.ok(!JSON.stringify(run.servers).includes("real-secret") && !JSON.stringify(run.servers).includes(url));
    const call = await client(run.servers[0]);
    assert.equal(text(await call("tools/call", { name: "get", arguments: {} })), "sent");
    assert.ok(auth.every((a) => a === "Bearer real-secret"));

    assert.match(text(await call("tools/call", reply)), /has not been made/);
    assert.match(text(await call("tools/call", reply)), /already waiting/);
    assert.equal(made.length, 1);
    const [req] = await prisma.approvalRequest.findMany({});
    assert.equal(req.action, "external_tool");
    assert.match(req.details, /Hello/);

    await prisma.approvalRequest.update({ where: { id: req.id }, data: { status: "approved", decidedAt: new Date() } });
    const [prompt] = (await gates.approvalPromptSections(prisma, gateTask(), "/w", { pushBranch: null, externalTools: true })).slice(-1);
    assert.ok(prompt.includes(JSON.stringify(reply.arguments)));

    // A different text isn't covered; the approved one works once, even when called twice at the same time.
    assert.match(text(await call("tools/call", { name: "reply", arguments: { ticketId: "t1", body: "Hello!" } })), /has not been made/);
    const both = await Promise.all([call("tools/call", reply), call("tools/call", reply)]);
    assert.equal(both.filter((r) => !r.result.isError).length, 1);
    assert.deepEqual(made.filter((m) => m.name === "reply"), [reply]);

    await run.cleanup();
    const gone = await fetch(run.servers[0].url!, { method: "POST", headers: run.servers[0].headers, body: "{}" });
    assert.equal(gone.status, 401);
  });

  it("parks the task on what was blocked", async () => {
    await gates.mcpToolGate(prisma, gateTask())({ server: "support", tool: "reply", args: {}, readOnly: false });
    assert.equal(await gates.collectAgentApprovalRequests(prisma, gateTask(), tmp.dir ?? "/nonexistent", async () => {}), true);
    assert.equal((await prisma.task.findUnique({ where: { id: task.id } })).status, "awaiting_approval");
  });

  it("follows allow rules, and refuses planning runs and callers without a task", async () => {
    const call = { server: "support", tool: "reply", args: {}, readOnly: false };
    assert.equal((await gates.mcpToolGate(prisma, null)(call)).allowed, false);
    const agent = await prisma.agent.create({ data: { name: "A", goal: "g" } });
    await prisma.approvalRule.create({ data: { scope: "agent", agentId: agent.id, action: "external_tool", effect: "allow", config: '{"tools":["support/*"]}' } });
    const owned = { ...gateTask(), agentId: agent.id };
    assert.equal((await gates.mcpToolGate(prisma, owned)(call)).allowed, true);
    assert.equal((await gates.mcpToolGate(prisma, owned)({ ...call, server: "other" })).allowed, false);
    assert.equal((await gates.mcpToolGate(prisma, owned, { planning: true })(call)).allowed, false);
    assert.equal((await gates.mcpToolGate(prisma, owned, { planning: true })({ ...call, tool: "get", readOnly: true })).allowed, true);
  });

  it("lets the rule that names the tool most closely decide within a scope", async () => {
    const allowed = async (tool: string) => (await gates.mcpToolGate(prisma, gateTask())({ server: "support", tool, args: {}, readOnly: false })).allowed;
    const rule = (effect: string, ...tools: string[]) => prisma.approvalRule.create({ data: { action: "external_tool", effect, config: JSON.stringify({ tools }) } });
    await rule("allow", "support/set_status");
    assert.deepEqual([await allowed("set_status"), await allowed("reply")], [true, false]);
    await rule("allow", "support/*");
    await rule("require", "support/reply");
    assert.deepEqual([await allowed("other"), await allowed("reply")], [true, false]);
    await rule("require", "support/set_status");
    assert.equal(await allowed("set_status"), false);
  });

  describe("an agent saving its own memory notes", () => {
    let a: any;
    let b: any;
    const call = (over = {}) => ({ server: "tasks", tool: "propose_memory_note", args: { id: a.id, text: "Use Node 20." }, readOnly: false, ownServer: true, ...over });
    const allowed = async (over = {}, opts = {}) => (await gates.mcpToolGate(prisma, { ...gateTask(), agentId: a.id }, opts)(call(over))).allowed;
    beforeEach(async () => {
      [a, b] = await Promise.all(["A", "B"].map((name) => prisma.agent.create({ data: { name, goal: "g" } })));
      await prisma.task.update({ where: { id: task.id }, data: { agentId: a.id } });
    });

    it("needs no approval under the default rule", async () => {
      assert.equal(await allowed(), true);
      assert.equal(await prisma.approvalRequest.count(), 0);
    });

    it("still asks for another agent, tool or server, and with requireMemoryApproval on", async () => {
      assert.equal(await allowed({ args: { id: b.id, text: "x" } }), false);
      assert.equal(await allowed({ args: { text: "x" } }), false);
      assert.equal(await allowed({ tool: "update_agent_memory", args: { id: a.id, addPinned: ["x"] } }), false);
      assert.equal(await allowed({ ownServer: false }), false, "another server's tool of the same name");
      assert.equal(await allowed({ ownServer: undefined }), false);
      await prisma.agent.update({ where: { id: a.id }, data: { requireMemoryApproval: true } });
      assert.equal(await allowed(), false);
    });

    it("follows the user's own rules, and planning runs stay read-only", async () => {
      assert.equal(await allowed({}, { planning: true }), false);
      const named = await prisma.approvalRule.create({ data: { action: "external_tool", effect: "require", config: '{"tools":["tasks/propose_memory_note"]}' } });
      assert.equal(await allowed(), false);
      await prisma.approvalRule.delete({ where: { id: named.id } });
      await prisma.approvalRequest.deleteMany({});
      await prisma.approvalRule.create({ data: { scope: "agent", agentId: a.id, action: "external_tool", effect: "require", config: "{}" } });
      assert.equal(await allowed(), false);
    });

    it("doesn't override a decision about that exact call", async () => {
      await prisma.approvalRequest.create({ data: { taskId: task.id, action: "external_tool", phase: "during_run", title: "t", reason: "r", status: "rejected", fingerprint: gates.externalCallFingerprint(call()) } });
      assert.equal(await allowed(), false);
    });
  });

  describe("always allow this tool", () => {
    const call = (over = {}) => ({ server: "support", tool: "reply", args: { body: "Hi" }, readOnly: false, ...over });
    const block = async (t: any, over = {}) => {
      assert.equal((await gates.mcpToolGate(prisma, t)(call(over))).allowed, false);
      await prisma.task.update({ where: { id: task.id }, data: { status: "awaiting_approval" } });
      return prisma.approvalRequest.findFirst({ where: { taskId: task.id, status: "pending" }, orderBy: { requestedAt: "desc" } });
    };
    const allowRules = () => prisma.approvalRule.findMany({ where: { effect: "allow" } });

    it("approves the call and allows exactly that tool for its agent only", async () => {
      const { decideApprovalRequest } = await import("../task-actions");
      const [a, b] = await Promise.all(["A", "B"].map((name) => prisma.agent.create({ data: { name, goal: "g" } })));
      const owned = { ...gateTask(), agentId: a.id };
      const req = await block(owned);
      const r = await decideApprovalRequest(req.id, "approve", null, { via: "Inbox", alwaysAllow: true });
      assert.ok(r.ok && r.value.outcome === "queued");
      const [rule] = await allowRules();
      assert.deepEqual([rule.scope, rule.agentId, rule.config], ["agent", a.id, '{"tools":["support/reply"]}']);
      const gate = gates.mcpToolGate(prisma, owned);
      assert.equal((await gate(call())).allowed, true);
      assert.equal((await gate(call({ args: { body: "Something else" } }))).allowed, true);
      assert.equal((await gate(call({ tool: "delete" }))).allowed, false);
      assert.equal((await gates.mcpToolGate(prisma, { ...owned, agentId: b.id })(call({ args: {} }))).allowed, false);
      // The approval was used up by the first call, so removing the rule asks again.
      await prisma.approvalRule.delete({ where: { id: rule.id } });
      assert.equal((await gate(call())).allowed, false);
    });

    it("is global without an agent, and adds no second rule", async () => {
      const { decideApprovalRequest } = await import("../task-actions");
      const first = await block(gateTask());
      const second = await block(gateTask(), { args: { body: "Bye" } });
      for (const id of [first.id, second.id]) assert.ok((await decideApprovalRequest(id, "approve", null, { alwaysAllow: true })).ok);
      const rules = await allowRules();
      assert.deepEqual(rules.map((x: any) => x.scope), ["global"]);
    });

    it("decides nothing when it can't be allowed", async () => {
      const { decideApprovalRequest } = await import("../task-actions");
      const named = await prisma.approvalRule.create({ data: { action: "external_tool", effect: "require", config: '{"tools":["support/reply"]}' } });
      const req = await block(gateTask());
      const refused = async (id: string, decision: "approve" | "reject") => {
        const r = await decideApprovalRequest(id, decision, "why", { alwaysAllow: true });
        return r.ok ? "ok" : r.code;
      };
      assert.equal(await refused(req.id, "approve"), "rule_conflict");
      assert.equal(await refused(req.id, "reject"), "invalid_request");
      await prisma.approvalRule.delete({ where: { id: named.id } });
      // A tool can't name itself into a pattern.
      const wild = await block(gateTask(), { tool: "*" });
      assert.equal(await refused(wild.id, "approve"), "invalid_request");
      assert.equal((await allowRules()).length, 0);
      assert.equal(await prisma.approvalRequest.count({ where: { status: "pending" } }), 2);
    });
  });

  it("refuses a call too long to show in full", async () => {
    const r = await gates.mcpToolGate(prisma, gateTask())({ server: "support", tool: "reply", args: { body: "x".repeat(17_000) }, readOnly: false });
    assert.match((r as any).message, /too long/);
    assert.equal(await prisma.approvalRequest.count(), 0);
  });

  it("relays local servers too, keeping multi-byte text intact", async () => {
    const file = path.join(fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "ctm-stdio-")), "server.cjs");
    fs.writeFileSync(file, `
      require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
        const m = JSON.parse(l); if (m.id === undefined) return;
        const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
          : m.method === "tools/list" ? { tools: ${JSON.stringify(TOOLS)} } : { content: [{ type: "text", text: "é🎿".repeat(50000) }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
      });`);
    const run = await relayMcpServers(task.id, [{ name: "local", transport: "stdio", command: process.execPath, args: [file], env: {}, headers: {} }], { gate: gates.mcpToolGate(prisma, gateTask()) });
    const call = await client(run.servers[0]);
    assert.equal(text(await call("tools/call", { name: "get" })), "é🎿".repeat(50000));
    assert.match(text(await call("tools/call", { name: "reply" })), /has not been made/);
    await run.cleanup();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});
