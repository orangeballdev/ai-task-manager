// The MCP chat tools (src/lib/mcp/chat-tools.ts) against a throwaway database and a local fake
// Messages API: list_chats / get_chat / send_chat_message through the real JSON-RPC dispatch,
// ownership with sign-in off and on (and tokens with no known owner), the same "not found" for
// missing and foreign chats, busy chats, the Chat page's validation, approvals left to the user,
// refusal for per-run tokens and from inside the assistant chat, one usage trace per turn, and
// tokens / OAuth grants recording the account behind them.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import http from "http";
import path from "path";
import type { AddressInfo } from "net";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-mcp-chat-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let store: typeof import("../assistant-store");
let runtime: typeof import("../assistant-runtime");
let config: McpServerConfig<unknown>;
/* eslint-enable @typescript-eslint/no-explicit-any */
let userA = "";
let userB = "";
let providerId = "";
let nextId = 1;

// ---------------------------------------------------------------------------
// Fake Anthropic Messages API (streaming text replies)
// ---------------------------------------------------------------------------

const replies: string[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const requests: any[] = [];
let server: http.Server;
let baseUrl = "";

function sse(res: http.ServerResponse, type: string, data: unknown) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`);
}

function startFakeAnthropic(): Promise<void> {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push(JSON.parse(raw || "{}"));
      const text = replies.shift();
      if (text === undefined) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "fake model ran out of replies" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      sse(res, "message_start", { message: { id: "msg", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      sse(res, "content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      sse(res, "content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      sse(res, "content_block_stop", { index: 0 });
      sse(res, "message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
      sse(res, "message_stop", {});
      res.end();
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function call(name: string, args: Record<string, unknown>, ctx: Record<string, unknown>, access: "read" | "write" = "write") {
  const res = await handleMcpMessage({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, config, { access, ctx: { origin: "https://tasks.example.com", ...ctx } });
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

const tokenOf = (userId: string | null) => ({ tokenId: "tok", tokenName: "Claude Code", tokenUserId: userId });

async function setAuthRequired(on: boolean) {
  await prisma.setting.upsert({ where: { key: "auth_required" }, create: { key: "auth_required", value: String(on) }, update: { value: String(on) } });
}

async function waitForReply(id: string, ctx: Record<string, unknown>) {
  for (let i = 0; i < 300; i++) {
    const r = await call("get_chat", { id }, ctx, "read");
    if (r.data.turn?.state !== "running" && !(await runtime.isConversationBusy(id))) return r.data;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("turn still running");
}

const storedMessages = async (id: string) => JSON.parse((await prisma.assistantConversation.findUnique({ where: { id } })).messages) as unknown[];

before(async () => {
  await startFakeAnthropic();
  prisma = (await import("../db")).prisma;
  store = await import("../assistant-store");
  runtime = await import("../assistant-runtime");
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
  userA = (await prisma.user.create({ data: { email: "a@example.com" } })).id;
  userB = (await prisma.user.create({ data: { email: "b@example.com" } })).id;
  providerId = (await prisma.aIProvider.create({
    data: { name: "Fake Anthropic", type: "api", isDefault: true, isEnabled: true, apiKey: "sk-test", baseUrl, model: "claude-opus-5-5" },
  })).id;
});

beforeEach(async () => {
  replies.length = 0;
  requests.length = 0;
  await setAuthRequired(false);
  await prisma.assistantConversation.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  server?.close();
  tmp.cleanup();
});

// ---------------------------------------------------------------------------

describe("tools and access levels", () => {
  it("a read-only token sees list_chats and get_chat but not send_chat_message, and can't call it", async () => {
    const res = await handleMcpMessage({ jsonrpc: "2.0", id: nextId++, method: "tools/list" }, config, { access: "read", ctx: tokenOf(userA) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const names = (res as any).result.tools.map((t: { name: string }) => t.name);
    assert.ok(names.includes("list_chats"));
    assert.ok(names.includes("get_chat"));
    assert.ok(!names.includes("send_chat_message"));
    const conv = await store.createConversation(userA, "Mine");
    const r = await call("send_chat_message", { id: conv.id, content: "hi" }, tokenOf(userA), "read");
    assert.equal(r.isError, true);
    assert.deepEqual(await storedMessages(conv.id), []);
  });
});

describe("ownership", () => {
  it("with sign-in off, an owned token reaches its account's chats and an unowned one the signed-out chats", async () => {
    const a = await store.createConversation(userA, "A's chat");
    const b = await store.createConversation(userB, "B's chat");
    const anon = await store.createConversation(null, "Signed-out chat");

    const listA = await call("list_chats", {}, tokenOf(userA), "read");
    assert.deepEqual(listA.data.chats.map((c: { id: string }) => c.id), [a.id]);
    assert.equal(listA.data.chats[0].title, "A's chat");
    assert.equal(listA.data.chats[0].source, "app");
    assert.equal(listA.data.chats[0].running, false);

    const listAnon = await call("list_chats", {}, tokenOf(null), "read");
    assert.deepEqual(listAnon.data.chats.map((c: { id: string }) => c.id), [anon.id]);

    // A token whose account was deleted is treated as unowned.
    const listGone = await call("list_chats", {}, tokenOf("deleted-user"), "read");
    assert.deepEqual(listGone.data.chats.map((c: { id: string }) => c.id), [anon.id]);
    assert.ok(b.id);
  });

  it("with sign-in required, an owned token still works and an unowned one gets a clear error", async () => {
    await setAuthRequired(true);
    const a = await store.createConversation(userA, "A's chat");
    await store.createConversation(null, "Signed-out chat");
    const listA = await call("list_chats", {}, tokenOf(userA), "read");
    assert.deepEqual(listA.data.chats.map((c: { id: string }) => c.id), [a.id]);

    for (const owner of [null, "deleted-user"]) {
      for (const [tool, args] of [["list_chats", {}], ["get_chat", { id: a.id }], ["send_chat_message", { id: a.id, content: "hi" }]] as const) {
        const r = await call(tool, args, tokenOf(owner));
        assert.equal(r.isError, true, `${tool} ${owner}`);
        assert.match(r.text, /isn't linked to an account, and sign-in is required/);
      }
    }
    assert.deepEqual(await storedMessages(a.id), []);
  });

  it("a missing chat and someone else's chat give the same not-found error", async () => {
    const b = await store.createConversation(userB, "B's chat");
    const foreign = await call("get_chat", { id: b.id }, tokenOf(userA), "read");
    const missing = await call("get_chat", { id: "nope" }, tokenOf(userA), "read");
    assert.equal(foreign.isError, true);
    assert.equal(missing.isError, true);
    assert.equal(foreign.text.replace(b.id, "<id>"), missing.text.replace("nope", "<id>"));
    const send = await call("send_chat_message", { id: b.id, content: "hi" }, tokenOf(userA));
    assert.equal(send.text.replace(b.id, "<id>"), missing.text.replace("nope", "<id>"));
    assert.deepEqual(await storedMessages(b.id), []);
  });
});

describe("send_chat_message", () => {
  it("runs a normal turn on the chat's last-used connection; the reply is readable with get_chat and on the Chat page", async () => {
    const conv = await store.createConversation(userA);
    await prisma.assistantConversation.update({ where: { id: conv.id }, data: { providerId, model: "claude-sonnet-5", effort: "low" } });
    replies.push("Hello from the assistant.");

    const sent = await call("send_chat_message", { id: conv.id, content: "  Hi there  " }, tokenOf(userA));
    assert.equal(sent.isError, false, sent.text);
    assert.equal(sent.data.chatId, conv.id);
    assert.equal(typeof sent.data.turnId, "string");
    assert.equal(sent.data.status, "running");

    const chat = await waitForReply(conv.id, tokenOf(userA));
    assert.equal(chat.turn.state, "completed");
    assert.equal(chat.turn.turnId, sent.data.turnId);
    assert.deepEqual(chat.transcript.messages.map((m: { role: string; text: string }) => [m.role, m.text]), [
      ["user", "Hi there"],
      ["assistant", "Hello from the assistant."],
    ]);
    // The first message names the chat, as on the Chat page.
    assert.equal(chat.title, "Hi there");
    // The chat's model went to the model call.
    assert.equal(requests[0].model, "claude-sonnet-5");

    // The Chat page's own view of the conversation shows the same.
    const detail = await store.conversationDetail((await store.findConversation(conv.id, userA))!);
    assert.deepEqual(detail.messages.map((m) => m.text), ["Hi there", "Hello from the assistant."]);

    // Usage is traced once for the turn, like a UI turn.
    const turns = await prisma.llmGatewayUsage.findMany({ where: { source: "chat", kind: "turn", conversationId: conv.id } });
    assert.equal(turns.length, 1);
    assert.equal(turns[0].userId, userA);
    assert.equal(await prisma.llmGatewayUsage.count({ where: { source: "chat", kind: "model", conversationId: conv.id } }), 1);
  });

  it("refuses while a reply is running and stores nothing", async () => {
    const conv = await store.createConversation(userA);
    await prisma.assistantTurn.create({ data: { conversationId: conv.id, status: "running", runningKey: conv.id, heartbeatAt: new Date() } });
    const listed = await call("list_chats", {}, tokenOf(userA), "read");
    assert.equal(listed.data.chats[0].running, true);
    const chat = await call("get_chat", { id: conv.id }, tokenOf(userA), "read");
    assert.equal(chat.data.turn.state, "running");

    const r = await call("send_chat_message", { id: conv.id, content: "hi" }, tokenOf(userA));
    assert.equal(r.isError, true);
    assert.match(r.text, /already running/);
    assert.deepEqual(await storedMessages(conv.id), []);
    assert.equal(requests.length, 0);
  });

  it("applies the Chat page's validation", async () => {
    const conv = await store.createConversation(userA);
    const empty = await call("send_chat_message", { id: conv.id, content: "   " }, tokenOf(userA));
    assert.equal(empty.isError, true);
    assert.match(empty.text, /'content' is required/);

    const long = await call("send_chat_message", { id: conv.id, content: "x".repeat(20_001) }, tokenOf(userA));
    assert.equal(long.isError, true);
    assert.match(long.text, /limited to 20000 characters/);

    // A disabled connection is never used: the chat's provider is skipped, and with nothing
    // else enabled the message is refused.
    const off = await prisma.aIProvider.create({ data: { name: "Off", type: "api", isEnabled: false, apiKey: "sk-off", baseUrl } });
    await prisma.aIProvider.update({ where: { id: providerId }, data: { isEnabled: false } });
    await prisma.assistantConversation.update({ where: { id: conv.id }, data: { providerId: off.id } });
    const disabled = await call("send_chat_message", { id: conv.id, content: "hi" }, tokenOf(userA));
    assert.equal(disabled.isError, true);
    assert.match(disabled.text, /None is enabled/);
    await prisma.aIProvider.update({ where: { id: providerId }, data: { isEnabled: true } });

    // A text-only (Codex) connection is refused when the chat already sent an image.
    const codex = await prisma.aIProvider.create({ data: { name: "Codex", type: "codex-cli", isEnabled: true } });
    await prisma.assistantConversation.update({ where: { id: conv.id }, data: { providerId: codex.id } });
    await prisma.assistantAttachment.create({ data: { conversationId: conv.id, name: "shot.png", mimeType: "image/png", kind: "image", size: 10, sentAt: new Date() } });
    const media = await call("send_chat_message", { id: conv.id, content: "hi" }, tokenOf(userA));
    assert.equal(media.isError, true);
    assert.match(media.text, /Codex connection/);

    assert.deepEqual(await storedMessages(conv.id), []);
    assert.equal(requests.length, 0);
    await prisma.aIProvider.deleteMany({ where: { id: { in: [off.id, codex.id] } } });
  });

  it("never approves pending actions: they stay pending and are listed by get_chat", async () => {
    const conv = await store.createConversation(userA);
    const action = await store.createAction(conv.id, conv.generation, "tu_1", "delete_task", { id: "t1" }, {
      title: "Delete task: Old", lines: ["Task t1 — Old"], destructive: true, count: 1,
    });
    replies.push("Okay.");
    const sent = await call("send_chat_message", { id: conv.id, content: "Yes, go ahead and delete it" }, tokenOf(userA));
    assert.equal(sent.isError, false, sent.text);
    const chat = await waitForReply(conv.id, tokenOf(userA));
    assert.equal((await prisma.assistantAction.findUnique({ where: { id: action.id } })).status, "pending");
    assert.deepEqual(chat.pendingActions.map((a: { id: string; destructive: boolean }) => [a.id, a.destructive]), [[action.id, true]]);
  });

  it("is refused for per-run tokens (reading too) and from inside the assistant chat", async () => {
    const conv = await store.createConversation(userA);
    for (const [tool, args] of [["list_chats", {}], ["get_chat", { id: conv.id }], ["send_chat_message", { id: conv.id, content: "hi" }]] as const) {
      const r = await call(tool, args, { ...tokenOf(userA), callerTaskId: "task_1" });
      assert.equal(r.isError, true, tool);
      assert.match(r.text, /aren't available to task or agent runs/);
    }
    const assistant = { tokenId: "assistant", tokenName: "Assistant", createdByUserId: userA, via: "the assistant" };
    const r = await call("send_chat_message", { id: conv.id, content: "hi" }, assistant);
    assert.equal(r.isError, true);
    assert.match(r.text, /can't send messages to a chat/);
    // Reading the user's own chats from the assistant is fine.
    assert.equal((await call("get_chat", { id: conv.id }, assistant, "read")).isError, false);
    assert.deepEqual(await storedMessages(conv.id), []);
  });
});

describe("tokens record their account", () => {
  it("Settings → MCP stores the signed-in creator, and auth hands it on", async () => {
    const { NextRequest } = await import("next/server");
    const { createSession } = await import("../auth/session");
    const route = await import("../../app/api/mcp-tokens/route");
    const { authenticateMcpRequest } = await import("../mcp/auth");
    const session = (await createSession(userA, "password", { get: () => null })).token;
    const make = (cookie?: string) =>
      route.POST(new NextRequest("http://tasks.example.com/api/mcp-tokens", {
        method: "POST",
        headers: { "content-type": "application/json", ...(cookie && { cookie: `tm_session=${cookie}` }) },
        body: JSON.stringify({ name: "Claude Code", access: "write" }),
      }));
    const signedIn = await (await make(session)).json();
    const auth = await authenticateMcpRequest(`Bearer ${signedIn.token}`);
    assert.ok(auth.ok);
    assert.equal(auth.token.userId, userA);
    const signedOut = await (await make()).json();
    const auth2 = await authenticateMcpRequest(`Bearer ${signedOut.token}`);
    assert.ok(auth2.ok);
    assert.equal(auth2.token.userId, null);
  });

  it("an OAuth grant belongs to whoever approved it, across refreshes", async () => {
    const oauth = await import("../mcp/oauth-store");
    await prisma.oAuthClient.create({ data: { id: "client_1", name: "Claude Code", redirectUris: JSON.stringify(["http://127.0.0.1:9999/cb"]) } });
    const client = (await oauth.findOAuthClient("client_1"))!;
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const code = await oauth.createAuthorizationCode({ clientId: client.id, redirectUri: "http://127.0.0.1:9999/cb", codeChallenge: challenge, access: "write", resource: null, createdByUserId: userB });
    const tokens = await oauth.exchangeAuthorizationCode(client, { code, redirectUri: "http://127.0.0.1:9999/cb", codeVerifier: verifier });
    const { authenticateMcpRequest } = await import("../mcp/auth");
    const auth = await authenticateMcpRequest(`Bearer ${tokens.access_token}`);
    assert.ok(auth.ok);
    assert.equal(auth.token.userId, userB);
    const refreshed = await oauth.refreshGrant(client, tokens.refresh_token);
    const auth2 = await authenticateMcpRequest(`Bearer ${refreshed.access_token}`);
    assert.ok(auth2.ok);
    assert.equal(auth2.token.userId, userB);
  });
});

