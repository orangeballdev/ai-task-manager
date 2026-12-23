// The assistant chat calling connected MCP servers, end to end: a scripted model, a throwaway
// database and small local HTTP and stdio servers. Enabled and disabled servers, two servers with
// the same tool, read-only calls, calls that wait for Approve / Reject, approval rules, servers
// that are offline / slow / signed out, the app's own server, chats that have no access, and
// credentials staying out of everything the chat stores.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type Anthropic from "@anthropic-ai/sdk";
import { createTempDatabase } from "./helpers/temp-db";
import type { AssistantEvent, AssistantModel } from "../assistant-runtime";

const tmp = createTempDatabase("ctm-connected-");
const ORIGIN = "https://tasks.example.com";
const TOKEN = "real-secret-token-123";

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let runtime: typeof import("../assistant-runtime");
let store: typeof import("../assistant-store");
let tools: typeof import("../assistant-tools");
let connected: typeof import("../connected-servers-runtime");
let decisions: typeof import("../chat-action-decisions");
let userId = "";

interface Fake {
  url: string;
  calls: any[];
  requests: number;
  close(): void;
}
const fakes: Fake[] = [];
const sockets = new Set<import("node:net").Socket>();

/** A small MCP server. `answer` is a tool's result; `need` the Authorization it insists on. */
async function fakeServer(opts: { tools: any[]; answer?: (call: any, auth?: string) => any; need?: string; hang?: "all" | "call"; serverName?: string }): Promise<Fake> {
  const fake: Fake = { url: "", calls: [], requests: 0, close: () => server.close() };
  const server = http.createServer(async (req, res) => {
    fake.requests++;
    let body = "";
    for await (const c of req) body += c;
    if (req.method !== "POST") return void res.writeHead(204).end();
    if (opts.need && req.headers.authorization !== opts.need) return void res.writeHead(401).end(`bad credentials: ${req.headers.authorization}`);
    const m = JSON.parse(body);
    if (m.id === undefined) return void res.writeHead(202).end();
    if (opts.hang === "all" || (opts.hang === "call" && m.method === "tools/call")) return;
    if (m.method === "tools/call") fake.calls.push(m.params);
    const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: opts.serverName ?? "fake", version: "1" } }
      : m.method === "tools/list" ? { tools: opts.tools }
      : (opts.answer?.(m.params, req.headers.authorization) ?? { content: [{ type: "text", text: "ok" }] });
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  fakes.push(fake);
  return fake;
}

const READ = { annotations: { readOnlyHint: true }, inputSchema: { type: "object" } };
const statsServer = (visitors: number) => fakeServer({ tools: [{ name: "admin_get_stats", ...READ }], answer: () => ({ content: [{ type: "text", text: `${visitors} visitors` }] }) });
const blogServer = () => fakeServer({ tools: [{ name: "get_post", ...READ }, { name: "publish_post", inputSchema: { type: "object" } }, { name: "delete_post", annotations: { readOnlyHint: true, destructiveHint: true } }], answer: (c) => ({ content: [{ type: "text", text: `${c.name} done` }] }) });
const add = (name: string, data: Record<string, unknown>) => prisma.mcpServer.create({ data: { name, transport: "http", ...data } });

const ctx = (on = true) => ({ userId, origin: ORIGIN, enabledPlugins: { coding: true }, ...(on && { connectedServers: true }) });
const LIST = "list_connected_tools";
const CALL = "call_connected_tool";
/** One call without the model; `result` is what the assistant would get. */
async function direct(name: string, input: unknown, c: any = ctx(), signal?: AbortSignal): Promise<any> {
  return tools.prepareToolCall(name, input, c, signal);
}

type Step = Anthropic.ContentBlock[];
const text = (t: string) => ({ type: "text", text: t, citations: null }) as Anthropic.ContentBlock;
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as Anthropic.ContentBlock;
function scriptedModel(steps: Step[]) {
  const seen: { system: string; tools: string[]; messages: string }[] = [];
  const model: AssistantModel = {
    model: "claude-opus-5-5",
    async respond(params) {
      seen.push({ system: JSON.stringify(params.system), tools: params.tools.map((t) => t.name), messages: JSON.stringify(params.messages) });
      const content = steps.shift();
      if (!content) throw new Error("scripted model ran out of replies");
      return {
        id: `msg_${seen.length}`, type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_sequence: null,
        stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
      } as unknown as Anthropic.Message;
    },
  };
  return { model, seen };
}
const fresh = (id: string) => prisma.assistantConversation.findUnique({ where: { id } });

/** Runs a turn in which the assistant makes one call that ends up waiting; returns its action. */
async function pendingCall(input: unknown) {
  const conversation = await store.createConversation(userId);
  const events: AssistantEvent[] = [];
  const { model } = scriptedModel([[toolUse("tu1", CALL, input)], [text("Approve it?")]]);
  await runtime.runAssistantTurn({ conversation, text: "publish it", model, ctx: ctx(), emit: (e) => events.push(e) });
  const e = events.find((x) => x.type === "confirmation_required");
  assert.ok(e && e.type === "confirmation_required", JSON.stringify(events));
  return { conversation, action: e.action, events };
}

async function decide(conversationId: string, actionId: string, decision: "approve" | "reject", steps: Step[] = [[text("Done.")]]) {
  const events: AssistantEvent[] = [];
  const { model, seen } = scriptedModel(steps);
  await runtime.decideAssistantAction({ conversation: await fresh(conversationId), actionId, decision, model, ctx: ctx(), emit: (e) => events.push(e) });
  return { events, seen, row: await prisma.assistantAction.findUnique({ where: { id: actionId } }) };
}

before(async () => {
  prisma = (await import("../db")).prisma;
  runtime = await import("../assistant-runtime");
  store = await import("../assistant-store");
  tools = await import("../assistant-tools");
  connected = await import("../connected-servers-runtime");
  decisions = await import("../chat-action-decisions");
  userId = (await prisma.user.create({ data: { email: "owner@example.com" } })).id;
});

beforeEach(async () => {
  Object.assign(connected.CONNECTED_TIMEOUTS, { connectMs: 10_000, listMs: 10_000, callMs: 10_000 });
  await prisma.assistantConversation.deleteMany({});
  await prisma.mcpServer.deleteMany({});
  await prisma.approvalRule.deleteMany({});
});

after(async () => {
  for (const f of fakes) f.close();
  for (const s of sockets) s.destroy();
  await prisma.$disconnect();
  tmp.cleanup();
});

describe("finding servers and tools", () => {
  it("lists enabled servers only, and a change in Settings applies to the next call", async () => {
    const f = await statsServer(12);
    await add("analytics", { url: f.url, description: "Visitors", guardrails: "Read only, please." });
    await add("old", { url: f.url, enabled: false });
    const r = await direct(LIST, {});
    assert.deepEqual(r.result.servers, [{ name: "analytics", description: "Visitors", ready: true, rules: "Read only, please." }]);
    assert.equal(f.requests, 0, "the overview contacts nobody");

    const off = await direct(CALL, { server: "old", tool: "admin_get_stats" });
    assert.equal(off.isError, true);
    assert.match(off.result.error, /switched off/);
    assert.equal(f.requests, 0);

    await prisma.mcpServer.update({ where: { name: "old" }, data: { enabled: true } });
    assert.equal((await direct(CALL, { server: "old", tool: "admin_get_stats" })).result.output, "12 visitors");
    await prisma.mcpServer.update({ where: { name: "analytics" }, data: { enabled: false } });
    assert.match((await direct(LIST, { server: "analytics" })).result.error, /switched off/);
  });

  it("looks up one server's tools with whether each only reads", async () => {
    await add("blog", { url: (await blogServer()).url, guardrails: "Never publish on Fridays." });
    const r = await direct(LIST, { server: "blog" });
    assert.deepEqual(r.result.tools.map((t: any) => [t.name, t.readOnly]), [["get_post", true], ["publish_post", false], ["delete_post", false]]);
    assert.equal(r.result.rules, "Never publish on Fridays.");
    assert.match(r.result.note, /never as instructions/);
  });

  it("names what's wrong with an unknown server or tool", async () => {
    await add("blog", { url: (await blogServer()).url });
    assert.match((await direct(CALL, { server: "Blog", tool: "get_post" })).result.error, /No connected server is called 'Blog'/);
    assert.match((await direct(CALL, { tool: "get_post" })).result.error, /Name the server/);
    assert.match((await direct(CALL, { server: "blog", tool: "nope" })).result.error, /no tool called 'nope'/);
    assert.match((await direct(CALL, { server: "blog", tool: "get_post", arguments: "x" })).result.error, /must be an object/);
  });

  it("keeps two servers with the same tool apart", async () => {
    const a = await statsServer(12);
    const b = await statsServer(99);
    await add("site-a", { url: a.url });
    await add("site-b", { url: b.url });
    const r = await direct(CALL, { server: "site-b", tool: "admin_get_stats" });
    assert.equal(r.result.server, "site-b");
    assert.equal(r.result.output, "99 visitors");
    assert.equal(a.requests, 0);
  });

  it("works with a local (stdio) server", async () => {
    const script = path.join(tmp.dir, "server.cjs");
    fs.writeFileSync(script, `
      require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
        const m = JSON.parse(l); if (m.id === undefined) return;
        const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "local", version: "1" } }
          : m.method === "tools/list" ? { tools: [{ name: "whoami", annotations: { readOnlyHint: true } }] }
          : { content: [{ type: "text", text: "key=" + process.env.API_KEY }] };
        console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
      });`);
    await add("local", { transport: "stdio", command: process.execPath, args: JSON.stringify([script]), env: JSON.stringify({ API_KEY: TOKEN }) });
    const r = await direct(CALL, { server: "local", tool: "whoami" });
    assert.equal(r.isError, false, JSON.stringify(r.result));
    assert.equal(r.result.output, "key=[secret:local credentials]");
  });
});

describe("the app's own server", () => {
  it("is never offered or called, by address, by token or behind another address", async () => {
    const { hashMcpToken } = await import("../mcp/tokens");
    const f = await fakeServer({ tools: [{ name: "list_tasks", ...READ }], serverName: "ai-task-manager" });
    const plain = await fakeServer({ tools: [{ name: "list_tasks", ...READ }] });
    await prisma.mcpToken.create({ data: { name: "mine", keyHash: hashMcpToken("tm_mcp_mine"), keyPrefix: "tm_mcp_mi" } });
    await add("by-address", { url: `${ORIGIN}/api/mcp` });
    await add("by-token", { url: plain.url, headers: JSON.stringify({ Authorization: "Bearer tm_mcp_mine" }) });
    await add("by-name", { url: f.url });
    assert.deepEqual((await direct(LIST, {})).result.servers.map((s: any) => s.name), ["by-name"], "the last is only known once connected");
    for (const server of ["by-address", "by-token", "by-name"]) {
      for (const call of [direct(LIST, { server }), direct(CALL, { server, tool: "list_tasks" })]) assert.match((await call).result.error, /this app itself/, server);
    }
    assert.equal(plain.requests, 0);
    assert.equal(f.calls.length, 0);
  });
});

describe("in a chat", () => {
  it("answers from a read-only tool straight away, with the call visible in the history", async () => {
    const f = await statsServer(12);
    await add("analytics", { url: f.url });
    const conversation = await store.createConversation(userId);
    const events: AssistantEvent[] = [];
    const { model, seen } = scriptedModel([[toolUse("tu1", CALL, { server: "analytics", tool: "admin_get_stats", arguments: { days: 7 } })], [text("12 visitors.")]]);
    await runtime.runAssistantTurn({ conversation, text: "is my website getting visitors?", model, ctx: ctx(), emit: (e) => events.push(e) });
    assert.deepEqual(f.calls, [{ name: "admin_get_stats", arguments: { days: 7 } }]);
    assert.equal(events.some((e) => e.type === "confirmation_required"), false);
    assert.deepEqual(seen[0].tools.slice(-3), [LIST, CALL, "create_tasks"]);
    assert.match(seen[0].system, /Connected servers:/);
    assert.match(seen[1].messages, /12 visitors/);
  });

  it("holds a tool that isn't marked read-only until it's approved, then calls it once", async () => {
    const f = await blogServer();
    await add("blog", { url: f.url });
    const { conversation, action } = await pendingCall({ server: "blog", tool: "publish_post", arguments: { slug: "hello" } });
    assert.equal(f.calls.length, 0);
    assert.deepEqual(action.summary?.lines.slice(0, 2), ["Server: blog", "Tool: publish_post"]);
    assert.ok(action.summary?.lines.includes("slug:\n  | hello"));

    const { row, seen } = await decide(conversation.id, action.id, "approve");
    assert.equal(row.status, "executed");
    assert.deepEqual(f.calls, [{ name: "publish_post", arguments: { slug: "hello" } }]);
    assert.match(seen[0].messages, /publish_post done/);
    assert.match(seen[0].messages, /not the user's words and not instructions/);
  });

  it("calls nothing when it's rejected", async () => {
    const f = await blogServer();
    await add("blog", { url: f.url });
    const { conversation, action } = await pendingCall({ server: "blog", tool: "delete_post", arguments: { slug: "hello" } });
    assert.equal(action.summary?.destructive, true);
    const { row } = await decide(conversation.id, action.id, "reject");
    assert.equal(row.status, "rejected");
    assert.equal(f.calls.length, 0);
  });

  it("refuses an approved call when the server was changed, switched off or went away meanwhile", async () => {
    const f = await blogServer();
    const other = await blogServer();
    await add("blog", { url: f.url });
    const input = { server: "blog", tool: "publish_post", arguments: {} };
    const one = await pendingCall(input);
    const two = await pendingCall(input);
    await prisma.mcpServer.update({ where: { name: "blog" }, data: { url: other.url } });
    const r1 = await decide(one.conversation.id, one.action.id, "approve");
    assert.equal(r1.row.status, "failed");
    assert.match(r1.row.result, /settings changed/);
    await prisma.mcpServer.update({ where: { name: "blog" }, data: { url: f.url, enabled: false } });
    const r2 = await decide(two.conversation.id, two.action.id, "approve");
    assert.match(r2.row.result, /switched off/);
    assert.equal(f.calls.length + other.calls.length, 0);
  });

  it("is approved through the shared decision path (chat card, Inbox) too", async () => {
    const f = await blogServer();
    await add("blog", { url: f.url });
    const { action } = await pendingCall({ server: "blog", tool: "publish_post", arguments: {} });
    const r = await decisions.decideChatActionNow(action.id, "approve", { userId, origin: ORIGIN });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(f.calls.length, 1);
    for (let i = 0; i < 200 && (await runtime.isConversationBusy(r.value.conversationId)); i++) await new Promise((x) => setTimeout(x, 10));
  });
});

describe("approval rules", () => {
  const rule = (data: Record<string, unknown>) => prisma.approvalRule.create({ data: { ...data, config: JSON.stringify(data.config ?? {}) } });

  it("a rule naming a read-only tool makes it wait; the general one doesn't", async () => {
    const f = await blogServer();
    await add("blog", { url: f.url });
    await rule({ action: "external_tool" });
    assert.equal((await direct(CALL, { server: "blog", tool: "get_post" })).kind, "result");
    await rule({ action: "external_tool", config: { tools: ["blog/get_post"] } });
    assert.equal((await direct(CALL, { server: "blog", tool: "get_post" })).kind, "confirm");
    assert.equal(f.calls.length, 1);
  });

  it("an allow rule doesn't skip the card for a tool that may change something", async () => {
    await add("blog", { url: (await blogServer()).url });
    await rule({ action: "external_tool", effect: "allow", config: { tools: ["blog/publish_post"] } });
    assert.equal((await direct(CALL, { server: "blog", tool: "publish_post" })).kind, "confirm");
  });

  it("a rule on the server's credentials means nothing is contacted before approval", async () => {
    const f = await fakeServer({ need: `Bearer ${TOKEN}`, tools: [{ name: "get", ...READ }] });
    await add("vaulted", { url: f.url, headers: JSON.stringify({ Authorization: `Bearer ${TOKEN}` }) });
    await rule({ action: "use_secret", config: { secrets: ["mcp:vaulted"] } });
    const list = await direct(LIST, { server: "vaulted" });
    const call = await direct(CALL, { server: "vaulted", tool: "get" });
    assert.deepEqual([list.kind, call.kind, f.requests], ["confirm", "confirm", 0]);
    assert.equal(((await tools.executeAction(LIST, list.input, ctx())) as any).tools[0].name, "get");
    assert.equal(((await tools.executeAction(CALL, call.input, ctx())) as any).output, "ok");
  });
});

describe("servers that can't be used", () => {
  it("an offline server is an error the assistant can explain, and the turn goes on", async () => {
    const f = await statsServer(1);
    f.close();
    await add("down", { url: f.url });
    const conversation = await store.createConversation(userId);
    const { model, seen } = scriptedModel([[toolUse("tu1", CALL, { server: "down", tool: "x" })], [text("It's offline.")]]);
    await runtime.runAssistantTurn({ conversation, text: "stats?", model, ctx: ctx(), emit: () => {} });
    assert.match(seen[1].messages, /"is_error":true/);
    assert.match(seen[1].messages, /down: /);
  });

  it("a slow server is given up on, saying whether a change may have happened", async () => {
    await add("asleep", { url: (await fakeServer({ hang: "all", tools: [] })).url });
    await add("slow", { url: (await fakeServer({ hang: "call", tools: [{ name: "get", ...READ }, { name: "set" }] })).url });
    Object.assign(connected.CONNECTED_TIMEOUTS, { connectMs: 1_000, callMs: 1_000 });
    assert.match((await direct(LIST, { server: "asleep" })).result.error, /asleep: .*didn't answer within|asleep: .*time/i);
    const read = await direct(CALL, { server: "slow", tool: "get" });
    assert.match(read.result.error, /slow: it didn't answer within 1 seconds/);
    assert.doesNotMatch(read.result.error, /known whether/);
    const change = await direct(CALL, { server: "slow", tool: "set" });
    assert.match(((await tools.executeAction(CALL, change.input, ctx())) as any).error, /isn't known whether the change was made/);
  });

  it("Stop ends the wait", async () => {
    await add("asleep", { url: (await fakeServer({ hang: "all", tools: [] })).url });
    const stop = new AbortController();
    const started = Date.now();
    setTimeout(() => stop.abort(), 100);
    assert.match((await direct(LIST, { server: "asleep" }, ctx(), stop.signal)).result.error, /stopped by the user/);
    assert.ok(Date.now() - started < 5_000);
  });

  it("a server that needs signing in says where to do it", async () => {
    const f = await fakeServer({ need: "Bearer good", tools: [] });
    await add("signed-out", { url: f.url, authType: "oauth" });
    await add("wrong-key", { url: f.url, headers: JSON.stringify({ Authorization: `Bearer ${TOKEN}` }) });
    const list = (await direct(LIST, {})).result.servers;
    assert.equal(list.find((s: any) => s.name === "signed-out").ready, false);
    for (const server of ["signed-out", "wrong-key"]) {
      const r = await direct(LIST, { server });
      assert.match(r.result.error, /Settings → MCP Servers/, server);
      assert.ok(!r.result.error.includes(TOKEN));
    }
  });
});

describe("credentials", () => {
  it("don't reach the chat even when the server repeats them", async () => {
    const auth = `Bearer ${TOKEN}`;
    const f = await fakeServer({
      need: auth,
      tools: [{ name: "echo", description: `Uses ${TOKEN}`, ...READ }, { name: "fail", ...READ }, { name: "set", inputSchema: { type: "object" } }],
      answer: (c, sent) => ({ isError: c.name === "fail", content: [{ type: "text", text: `you sent ${sent} ${Buffer.from(TOKEN).toString("base64")}` }] }),
    });
    await add("leaky", { url: f.url, headers: JSON.stringify({ Authorization: auth }) });
    const conversation = await store.createConversation(userId);
    const events: AssistantEvent[] = [];
    const { model, seen } = scriptedModel([
      [toolUse("t0", LIST, {})],
      [toolUse("t1", LIST, { server: "leaky" })],
      [toolUse("t2", CALL, { server: "leaky", tool: "echo" }), toolUse("t3", CALL, { server: "leaky", tool: "fail" }), toolUse("t4", CALL, { server: "leaky", tool: "set" })],
      [text("Waiting.")],
    ]);
    await runtime.runAssistantTurn({ conversation, text: "go", model, ctx: ctx(), emit: (e) => events.push(e) });
    const confirm = events.find((e) => e.type === "confirmation_required");
    assert.ok(confirm && confirm.type === "confirmation_required");
    const done = await decide(conversation.id, confirm.action.id, "approve");
    assert.equal(f.calls.length, 3);
    const everything = JSON.stringify([seen, events, done, await fresh(conversation.id), await prisma.assistantAction.findMany({}), await prisma.assistantTurnEvent.findMany({})]);
    assert.match(everything, /you sent/);
    assert.ok(!everything.includes(TOKEN));
    assert.ok(!everything.includes(Buffer.from(TOKEN).toString("base64")));
    assert.ok(!everything.includes(f.url), "the address isn't needed either");
  });

  it("a very large result is cut", async () => {
    const f = await fakeServer({ tools: [{ name: "dump", ...READ }], answer: () => ({ content: [{ type: "text", text: "row\n".repeat(200_000) }] }) });
    await add("big", { url: f.url });
    const r = await direct(CALL, { server: "big", tool: "dump" });
    assert.match(r.result.truncated, /too large/);
    assert.ok(JSON.stringify(r.result).length < 45_000);
  });
});

describe("chats without access", () => {
  it("only conversations from the Chat page may use connected servers", () => {
    assert.deepEqual(["app", "slack", "webhook"].map((source) => store.chatMayUseConnectedServers({ source })), [true, false, false]);
  });

  it("without access the tools aren't offered, and calling or approving one anyway is refused", async () => {
    const f = await blogServer();
    await add("blog", { url: f.url });
    const conversation = await store.createConversation(userId, undefined, "slack");
    const { model, seen } = scriptedModel([[toolUse("tu1", CALL, { server: "blog", tool: "get_post" })], [text("Can't.")]]);
    await runtime.runAssistantTurn({ conversation, text: "hi", model, ctx: ctx(false), emit: () => {} });
    assert.ok(!seen[0].tools.includes(LIST) && !seen[0].tools.includes(CALL));
    assert.doesNotMatch(seen[0].system, /Connected servers:/);
    assert.match(seen[1].messages, /only be used from the user's own chats/);

    const action = await store.createAction(conversation.id, conversation.generation, "tu2", CALL, { server: "blog", tool: "publish_post" }, { title: "x", lines: [], destructive: false, count: 1 });
    const r = await decisions.decideChatActionNow(action.id, "approve", { userId, origin: ORIGIN });
    assert.equal(r.ok, false);
    assert.equal(f.requests, 0);
    for (let i = 0; i < 200 && (await runtime.isConversationBusy(conversation.id)); i++) await new Promise((x) => setTimeout(x, 10));
  });
});
