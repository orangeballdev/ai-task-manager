// End to end through the chat's HTTP API, as the Chat page drives it: the real route
// handlers (src/app/api/assistant/**), a throwaway database and attachments dir, two
// signed-in users, and the real Anthropic SDK streaming from a local fake Messages API.
// Covers chatting, uploading files (limits, ownership, the content reaching the model),
// and creating tasks from chat — one at once, several behind Approve — and clearing a
// conversation's history (storage, model context, an in-flight reply, stale approvals).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-chat-e2e-");
const attachmentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-chat-files-"));
process.env.ATTACHMENTS_PATH = attachmentsDir;
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let NextRequestCtor: typeof import("next/server").NextRequest;
let conversationsRoute: typeof import("../../app/api/assistant/conversations/route");
let conversationRoute: typeof import("../../app/api/assistant/conversations/[id]/route");
let messagesRoute: typeof import("../../app/api/assistant/conversations/[id]/messages/route");
let actionsRoute: typeof import("../../app/api/assistant/conversations/[id]/actions/[actionId]/route");
let attachmentsRoute: typeof import("../../app/api/assistant/conversations/[id]/attachments/route");
let attachmentRoute: typeof import("../../app/api/assistant/conversations/[id]/attachments/[attachmentId]/route");
let resolveAssistantModel: typeof import("../assistant-http").resolveAssistantModel;
/* eslint-enable @typescript-eslint/no-explicit-any */

const REPOS = [
  { url: "git@github.com:acme/api.git", alias: "api" },
  { url: "https://github.com/acme/web.git", alias: "web" },
  { url: "https://github.com/acme/infra.git", alias: "infra" },
];

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const PLAN = "# Plan\n1. Rename CLAUDE.md to AGENTS.md\n2. Update links\n";

// ---------------------------------------------------------------------------
// Fake Anthropic Messages API (streaming)
// ---------------------------------------------------------------------------

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = (body: any) => Block[] | Promise<Block[]>;

const replies: Reply[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const requests: any[] = [];
let server: http.Server;
let baseUrl = "";

function sse(res: http.ServerResponse, type: string, data: unknown) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`);
}

function streamReply(res: http.ServerResponse, blocks: Block[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  sse(res, "message_start", {
    message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
  });
  blocks.forEach((b, index) => {
    if (b.type === "text") {
      sse(res, "content_block_start", { index, content_block: { type: "text", text: "" } });
      // Two deltas, so streaming is exercised.
      const mid = Math.ceil(b.text.length / 2);
      for (const part of [b.text.slice(0, mid), b.text.slice(mid)]) {
        if (part) sse(res, "content_block_delta", { index, delta: { type: "text_delta", text: part } });
      }
    } else {
      sse(res, "content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      sse(res, "content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    sse(res, "content_block_stop", { index });
  });
  const stop = blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
  sse(res, "message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
  sse(res, "message_stop", {});
  res.end();
}

function startFakeAnthropic(): Promise<void> {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(raw);
      requests.push(body);
      const reply = replies.shift();
      if (!reply) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "fake model ran out of replies" } }));
        return;
      }
      Promise.resolve()
        .then(() => reply(body))
        .then(
          (blocks) => streamReply(res, blocks),
          (err) => {
            // An assertion inside a reply failed: fail the turn loudly.
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: String(err) } }));
          },
        );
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
// HTTP helpers
// ---------------------------------------------------------------------------

let tokenA = "";
let tokenB = "";
let userA = "";

function request(url: string, init: { method?: string; token?: string; json?: unknown; form?: FormData } = {}) {
  const headers: Record<string, string> = { host: "tasks.example.com" };
  if (init.token) headers.cookie = `tm_session=${init.token}`;
  let body: BodyInit | undefined;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.form) {
    body = init.form;
  }
  return new NextRequestCtor(`http://tasks.example.com${url}`, { method: init.method ?? "GET", headers, body });
}

const p = <T extends object>(v: T) => ({ params: Promise.resolve(v) });

interface Event {
  type: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any;
}

/**
 * The turn's events from a streamed response (the turn runs in the background; the stream
 * follows it to the end). The stream framing — `attached` first, `turn_end` last — is
 * checked and left out.
 */
async function events(res: Response): Promise<Event[]> {
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const text = await res.text();
  const all = text
    .split("\n\n")
    .filter((c) => c.startsWith("data: "))
    .map((c) => JSON.parse(c.slice(6)) as Event);
  assert.equal(all[0]?.type, "attached");
  assert.equal(all.at(-1)?.type, "turn_end");
  return all.filter((e) => e.type !== "attached" && e.type !== "turn_end");
}

function upload(convId: string, token: string, files: { name: string; type: string; data: Buffer | string }[]) {
  const form = new FormData();
  for (const f of files) form.append("file", new Blob([typeof f.data === "string" ? f.data : new Uint8Array(f.data)], { type: f.type }), f.name);
  return attachmentsRoute.POST(request(`/api/assistant/conversations/${convId}/attachments`, { method: "POST", token, form }), p({ id: convId }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function userBlocks(body: any): any[] {
  const last = body.messages[body.messages.length - 1];
  return Array.isArray(last.content) ? last.content : [{ type: "text", text: last.content }];
}

before(async () => {
  await startFakeAnthropic();
  prisma = (await import("../db")).prisma;
  NextRequestCtor = (await import("next/server")).NextRequest;
  conversationsRoute = await import("../../app/api/assistant/conversations/route");
  conversationRoute = await import("../../app/api/assistant/conversations/[id]/route");
  messagesRoute = await import("../../app/api/assistant/conversations/[id]/messages/route");
  actionsRoute = await import("../../app/api/assistant/conversations/[id]/actions/[actionId]/route");
  attachmentsRoute = await import("../../app/api/assistant/conversations/[id]/attachments/route");
  attachmentRoute = await import("../../app/api/assistant/conversations/[id]/attachments/[attachmentId]/route");
  resolveAssistantModel = (await import("../assistant-http")).resolveAssistantModel;
  const { createSession } = await import("../auth/session");

  const a = await prisma.user.create({ data: { email: "a@example.com" } });
  const b = await prisma.user.create({ data: { email: "b@example.com" } });
  userA = a.id;
  const noHeaders = { get: () => null };
  tokenA = (await createSession(a.id, "password", noHeaders)).token;
  tokenB = (await createSession(b.id, "password", noHeaders)).token;
  await prisma.setting.create({ data: { key: "saved_repo_presets", value: JSON.stringify(REPOS) } });
  await prisma.aIProvider.create({
    data: { name: "Fake Anthropic", type: "api", isDefault: true, isEnabled: true, apiKey: "sk-test", baseUrl, model: "claude-opus-5-5" },
  });
});

after(async () => {
  await prisma.$disconnect();
  server.close();
  tmp.cleanup();
  fs.rmSync(attachmentsDir, { recursive: true, force: true });
});

describe("chat end to end", () => {
  let convId = "";
  const sent: { plan: string; png: string } = { plan: "", png: "" };

  it("starts a conversation for the signed-in user", async () => {
    const res = await conversationsRoute.POST(request("/api/assistant/conversations", { method: "POST", token: tokenA, json: {} }));
    assert.equal(res.status, 201);
    const body = await res.json();
    convId = body.id;
    assert.equal(body.title, "New conversation");
    assert.deepEqual(body.attachments, []);
    const row = await prisma.assistantConversation.findUnique({ where: { id: convId } });
    assert.equal(row.createdByUserId, userA);
  });

  it("uploads files with type, size and ownership checks", async () => {
    const ok = await upload(convId, tokenA, [
      { name: "plan.md", type: "text/markdown", data: PLAN },
      { name: "screenshot.png", type: "image/png", data: PNG },
    ]);
    assert.equal(ok.status, 201);
    const { attachments } = await ok.json();
    assert.deepEqual(attachments.map((a: { name: string; kind: string; sent: boolean }) => [a.name, a.kind, a.sent]), [
      ["plan.md", "text", false],
      ["screenshot.png", "image", false],
    ]);
    sent.plan = attachments[0].id;
    sent.png = attachments[1].id;
    assert.ok(fs.existsSync(path.join(attachmentsDir, "assistant", convId, sent.plan)));

    const exe = await upload(convId, tokenA, [{ name: "tool.exe", type: "application/octet-stream", data: "MZ" }]);
    assert.equal(exe.status, 400);
    assert.match((await exe.json()).error, /can't be attached/);

    const fakeImage = await upload(convId, tokenA, [{ name: "evil.png", type: "image/png", data: "<script>alert(1)</script>" }]);
    assert.equal(fakeImage.status, 400);
    assert.match((await fakeImage.json()).error, /isn't a PNG, JPEG, GIF or WebP image/);

    const big = await upload(convId, tokenA, [{ name: "huge.txt", type: "text/plain", data: "x".repeat(1024 * 1024 + 1) }]);
    assert.equal(big.status, 413);

    // Another user can't upload to, list or read this conversation's files.
    assert.equal((await upload(convId, tokenB, [{ name: "a.txt", type: "text/plain", data: "hi" }])).status, 404);
    const list = await attachmentsRoute.GET(request(`/api/assistant/conversations/${convId}/attachments`, { token: tokenB }), p({ id: convId }));
    assert.equal(list.status, 404);
    const read = await attachmentRoute.GET(request(`/x`, { token: tokenB }), p({ id: convId, attachmentId: sent.plan }));
    assert.equal(read.status, 404);

    // The owner reads it back: text is served as a plain-text download, never rendered.
    const mine = await attachmentRoute.GET(request(`/x`, { token: tokenA }), p({ id: convId, attachmentId: sent.plan }));
    assert.equal(mine.status, 200);
    assert.equal(mine.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.match(mine.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.equal(mine.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await mine.text(), PLAN);
  });

  it("chats with the files as context and prepares one task per repository for approval", async () => {
    replies.push(
      (body) => {
        const blocks = userBlocks(body);
        // The files reached the model as content, not as markers.
        const fileText = blocks.find((b) => b.type === "text" && b.text.startsWith('<attached_file name="plan.md">'));
        assert.ok(fileText, "plan.md content is in the request");
        assert.ok(fileText.text.includes("Rename CLAUDE.md to AGENTS.md"));
        const image = blocks.find((b) => b.type === "image");
        assert.deepEqual(image.source, { type: "base64", media_type: "image/png", data: PNG.toString("base64") });
        assert.equal(blocks[blocks.length - 1].text, "Do step 1 of the plan on all my repositories");
        return [
          { type: "text", text: "I'll prepare one task per repository." },
          {
            type: "tool_use",
            id: "tu_bulk",
            name: "create_tasks",
            input: { template: { title: "Rename CLAUDE.md to AGENTS.md", description: "Rename CLAUDE.md to AGENTS.md in {repo} and fix links." }, repositories: "all" },
          },
        ];
      },
      (body) => {
        const result = userBlocks(body).find((b) => b.type === "tool_result");
        assert.match(result.content, /awaiting_confirmation/);
        return [{ type: "text", text: "Three tasks are ready — **approve** to create them." }];
      },
    );

    const res = await messagesRoute.POST(
      request(`/api/assistant/conversations/${convId}/messages`, {
        method: "POST",
        token: tokenA,
        json: { content: "Do step 1 of the plan on all my repositories", attachmentIds: [sent.plan, sent.png] },
      }),
      p({ id: convId }),
    );
    const ev = await events(res);
    const types = ev.map((e) => e.type);
    assert.ok(!types.includes("error"), JSON.stringify(ev.filter((e) => e.type === "error")));
    assert.deepEqual(types.filter((t) => t !== "text"), ["tool_call", "tool_result", "confirmation_required", "done"]);
    const streamed = ev.filter((e) => e.type === "text").map((e) => e.text).join("");
    assert.equal(streamed, "I'll prepare one task per repository.Three tasks are ready — **approve** to create them.");
    const confirmation = ev.find((e) => e.type === "confirmation_required") as unknown as { action: { id: string; status: string; summary: { count: number; lines: string[] } } };
    assert.equal(confirmation.action.status, "pending");
    assert.equal(confirmation.action.summary.count, 3);
    assert.equal(await prisma.task.count(), 0, "nothing is created before approval");

    // The stored history keeps only markers (the bytes stay on disk).
    const row = await prisma.assistantConversation.findUnique({ where: { id: convId } });
    assert.ok(!row.messages.includes(PNG.toString("base64")));
    assert.match(row.messages, /#att:/);
    assert.equal(row.title, "Do step 1 of the plan on all my repositories");
  });

  it("shows the transcript with attachments, tool results and the pending action", async () => {
    const res = await conversationRoute.GET(request(`/api/assistant/conversations/${convId}`, { token: tokenA }), p({ id: convId }));
    const d = await res.json();
    assert.deepEqual(d.messages[0].attachments.map((a: { name: string }) => a.name), ["plan.md", "screenshot.png"]);
    assert.equal(d.messages[0].text, "Do step 1 of the plan on all my repositories");
    const call = d.messages[1].toolCalls[0];
    assert.equal(call.name, "create_tasks");
    assert.ok(call.result.awaitingActionId);
    assert.deepEqual(d.actions.map((a: { status: string }) => a.status), ["pending"]);
    assert.ok(d.attachments.every((a: { sent: boolean }) => a.sent));

    const list = await conversationsRoute.GET(request("/api/assistant/conversations", { token: tokenA }));
    assert.equal((await list.json()).conversations[0].pendingActions, 1);
    // Not visible to anyone else.
    const other = await conversationRoute.GET(request(`/api/assistant/conversations/${convId}`, { token: tokenB }), p({ id: convId }));
    assert.equal(other.status, 404);
    const otherList = await conversationsRoute.GET(request("/api/assistant/conversations", { token: tokenB }));
    assert.deepEqual((await otherList.json()).conversations, []);
  });

  it("refuses to resend or remove a file that was already sent", async () => {
    const again = await messagesRoute.POST(
      request(`/api/assistant/conversations/${convId}/messages`, { method: "POST", token: tokenA, json: { content: "again", attachmentIds: [sent.plan] } }),
      p({ id: convId }),
    );
    assert.equal(again.status, 400);
    assert.match((await again.json()).error, /already sent/);
    const del = await attachmentRoute.DELETE(request(`/x`, { method: "DELETE", token: tokenA }), p({ id: convId, attachmentId: sent.plan }));
    assert.equal(del.status, 409);
  });

  it("creates the tasks when the user approves, and the assistant reports back", async () => {
    const action = await prisma.assistantAction.findFirst({ where: { conversationId: convId } });
    replies.push((body) => {
      const note = userBlocks(body).find((b) => b.type === "text" && b.text.startsWith("[The user approved action"));
      assert.ok(note, "the decision note is sent to the model");
      return [{ type: "text", text: "Created 3 tasks." }];
    });
    // Someone else can't decide it.
    const foreign = await actionsRoute.POST(
      request(`/x`, { method: "POST", token: tokenB, json: { decision: "approve" } }),
      p({ id: convId, actionId: action.id }),
    );
    assert.equal(foreign.status, 404);

    const res = await actionsRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: { decision: "approve" } }), p({ id: convId, actionId: action.id }));
    const ev = await events(res);
    const result = ev.find((e) => e.type === "action_result") as unknown as { action: { status: string; result: { created: number; results: { task: { id: string; title: string } }[] } } };
    assert.equal(result.action.status, "executed");
    assert.equal(result.action.result.created, 3);
    assert.equal(ev.filter((e) => e.type === "text").map((e) => e.text).join(""), "Created 3 tasks.");

    const tasks = await prisma.task.findMany({ include: { repos: true }, orderBy: { createdAt: "asc" } });
    assert.equal(tasks.length, 3);
    assert.ok(tasks.every((t: { createdByUserId: string }) => t.createdByUserId === userA));
    assert.deepEqual(tasks.map((t: { repos: { url: string }[] }) => t.repos[0].url).sort(), REPOS.map((r) => r.url).sort());
    assert.deepEqual(result.action.result.results.map((r) => r.task.id).sort(), tasks.map((t: { id: string }) => t.id).sort());

    const twice = await actionsRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: { decision: "approve" } }), p({ id: convId, actionId: action.id }));
    assert.equal(twice.status, 409);
  });

  it("creates a single task straight away and links it in the transcript", async () => {
    replies.push(
      () => [
        {
          type: "tool_use",
          id: "tu_one",
          name: "create_tasks",
          input: { tasks: [{ title: "Fix README links", description: "Fix the broken links in README.md.", repos: [REPOS[0].url] }] },
        },
      ],
      () => [{ type: "text", text: "Done — created **Fix README links**." }],
    );
    const res = await messagesRoute.POST(
      request(`/api/assistant/conversations/${convId}/messages`, { method: "POST", token: tokenA, json: { content: "Also fix the README links in api" } }),
      p({ id: convId }),
    );
    const ev = await events(res);
    assert.deepEqual(ev.map((e) => e.type).filter((t) => t !== "text"), ["tool_call", "tool_result", "done"]);
    const tr = ev.find((e) => e.type === "tool_result") as unknown as { isError: boolean; result: { created: number; results: { task: { id: string } }[] } };
    assert.equal(tr.isError, false);
    assert.equal(tr.result.created, 1);
    const id = tr.result.results[0].task.id;
    const task = await prisma.task.findUnique({ where: { id } });
    assert.equal(task.title, "Fix README links");
    assert.equal(task.createdByUserId, userA);

    const d = await (await conversationRoute.GET(request(`/x`, { token: tokenA }), p({ id: convId }))).json();
    const last = d.messages.filter((m: { role: string; toolCalls?: unknown[] }) => m.role === "assistant" && m.toolCalls).pop();
    assert.deepEqual(last.toolCalls[0].result.tasks, [{ id, title: "Fix README links", status: task.status }]);
  });

  it("sends a file without text, and removes unsent files", async () => {
    const up = await upload(convId, tokenA, [{ name: "data.csv", type: "text/csv", data: "a,b\n1,2\n" }]);
    const [csv] = (await up.json()).attachments;
    replies.push((body) => {
      const blocks = userBlocks(body);
      assert.equal(blocks.length, 1);
      assert.match(blocks[0].text, /^<attached_file name="data\.csv">\na,b\n1,2\n/);
      return [{ type: "text", text: "Two columns, one row." }];
    });
    const res = await messagesRoute.POST(
      request(`/x`, { method: "POST", token: tokenA, json: { content: "", attachmentIds: [csv.id] } }),
      p({ id: convId }),
    );
    assert.ok((await events(res)).some((e) => e.type === "done"));

    const up2 = await upload(convId, tokenA, [{ name: "draft.txt", type: "text/plain", data: "draft" }]);
    const [draft] = (await up2.json()).attachments;
    const file = path.join(attachmentsDir, "assistant", convId, draft.id);
    assert.ok(fs.existsSync(file));
    const del = await attachmentRoute.DELETE(request(`/x`, { method: "DELETE", token: tokenA }), p({ id: convId, attachmentId: draft.id }));
    assert.equal(del.status, 200);
    assert.ok(!fs.existsSync(file));

    // An empty message with no files is refused.
    const empty = await messagesRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: { content: "  " } }), p({ id: convId }));
    assert.equal(empty.status, 400);
  });

  it("refuses a second message while a turn runs, before storing it or claiming its files (the chat keeps it queued)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const seen = requests.length;
    replies.push(async () => {
      await gate;
      return [{ type: "text", text: "Finally done." }];
    });
    const first = messagesRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: { content: "slow one" } }), p({ id: convId }));
    const firstEvents = first.then(events);
    // The turn is waiting on the model: the conversation is busy.
    for (let i = 0; i < 200 && requests.length === seen; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(requests.length, seen + 1);

    const up = await upload(convId, tokenA, [{ name: "queued.txt", type: "text/plain", data: "queued" }]);
    const [file] = (await up.json()).attachments;
    const second = await messagesRoute.POST(
      request(`/x`, { method: "POST", token: tokenA, json: { content: "queued one", attachmentIds: [file.id] } }),
      p({ id: convId }),
    );
    assert.equal(second.status, 409);
    assert.match((await second.json()).error, /still answering/);
    const row = await prisma.assistantAttachment.findUnique({ where: { id: file.id } });
    assert.equal(row.sentAt, null); // still unsent, so the retry can send it

    release();
    assert.ok((await firstEvents).some((e) => e.type === "done"));
    const history = JSON.stringify((await prisma.assistantConversation.findUnique({ where: { id: convId } })).messages);
    assert.doesNotMatch(history, /queued one/);

    // Once the reply finished, the queued message goes through.
    replies.push(() => [{ type: "text", text: "Got the queued one." }]);
    const retry = await messagesRoute.POST(
      request(`/x`, { method: "POST", token: tokenA, json: { content: "queued one", attachmentIds: [file.id] } }),
      p({ id: convId }),
    );
    assert.equal(retry.status, 200);
    assert.ok((await events(retry)).some((e) => e.type === "done"));
  });

  it("explains when no AI provider is enabled", async () => {
    await prisma.aIProvider.updateMany({ data: { isEnabled: false } });
    try {
      const res = await messagesRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: { content: "hello?" } }), p({ id: convId }));
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /needs an AI provider/);
    } finally {
      await prisma.aIProvider.updateMany({ data: { isEnabled: true } });
    }
  });

  it("runs on a subscription CLI connection when that's the only one enabled", async () => {
    await prisma.aIProvider.updateMany({ data: { isEnabled: false } });
    const cli = await prisma.aIProvider.create({ data: { name: "Claude subscription", type: "cli", isEnabled: true } });
    try {
      // A model saved for another vendor is dropped; the connection's own model is used.
      const resolved = await resolveAssistantModel(null, "gpt-5");
      assert.ok(resolved.ok);
      assert.equal(resolved.value.provider.id, cli.id);
      assert.equal(resolved.value.model.model, "default");
    } finally {
      await prisma.aIProvider.delete({ where: { id: cli.id } });
      await prisma.aIProvider.updateMany({ data: { isEnabled: true } });
    }
  });

  it("deleting the conversation removes its files but keeps the tasks", async () => {
    const dir = path.join(attachmentsDir, "assistant", convId);
    assert.ok(fs.existsSync(dir));
    const res = await conversationRoute.DELETE(request(`/x`, { method: "DELETE", token: tokenA }), p({ id: convId }));
    assert.equal(res.status, 200);
    assert.ok(!fs.existsSync(dir));
    assert.equal(await prisma.assistantAttachment.count(), 0);
    assert.equal(await prisma.task.count(), 4);
  });
});

describe("clearing a conversation's history", () => {
  let convId = "";
  let staleActionId = "";

  const send = (content: string, json: Record<string, unknown> = {}) =>
    messagesRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: { content, ...json } }), p({ id: convId }));
  const clear = (token = tokenA) => messagesRoute.DELETE(request(`/x`, { method: "DELETE", token }), p({ id: convId }));

  it("removes messages, tool calls, pending confirmations and files from the server", async () => {
    const created = await conversationsRoute.POST(request("/api/assistant/conversations", { method: "POST", token: tokenA, json: {} }));
    convId = (await created.json()).id;
    const up = await upload(convId, tokenA, [{ name: "secret-plan.md", type: "text/markdown", data: "SECRET PLAN" }]);
    const [file] = (await up.json()).attachments;
    replies.push(
      () => [
        {
          type: "tool_use",
          id: "tu_clear_bulk",
          name: "create_tasks",
          input: { template: { title: "Bump deps", description: "Bump dependencies in {repo}." }, repositories: "all" },
        },
      ],
      () => [{ type: "text", text: "Approve to create them." }],
    );
    const ev = await events(await send("Remember the word PINEAPPLE and bump deps everywhere", { attachmentIds: [file.id] }));
    const confirmation = ev.find((e) => e.type === "confirmation_required");
    assert.ok(confirmation);
    staleActionId = confirmation.action.id;
    const dir = path.join(attachmentsDir, "assistant", convId);
    assert.ok(fs.existsSync(dir));

    // Someone else can't clear it.
    assert.equal((await clear(tokenB)).status, 404);

    const res = await clear();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual([body.messages, body.actions, body.attachments], [[], [], []]);
    assert.equal(body.title, "New conversation");

    const row = await prisma.assistantConversation.findUnique({ where: { id: convId } });
    assert.equal(row.messages, "[]");
    assert.equal(row.generation, 1);
    assert.equal(await prisma.assistantAction.count({ where: { conversationId: convId } }), 0);
    assert.equal(await prisma.assistantAttachment.count({ where: { conversationId: convId } }), 0);
    assert.ok(!fs.existsSync(dir), "the attached files are deleted from disk");

    // A reload (GET) shows an empty chat; the sidebar no longer counts the approval.
    const d = await (await conversationRoute.GET(request(`/x`, { token: tokenA }), p({ id: convId }))).json();
    assert.deepEqual([d.messages, d.actions, d.attachments], [[], [], []]);
    const list = await (await conversationsRoute.GET(request("/api/assistant/conversations", { token: tokenA }))).json();
    const item = list.conversations.find((c: { id: string }) => c.id === convId);
    assert.equal(item.pendingActions, 0);
  });

  it("can't approve or reject a confirmation from before the clear", async () => {
    for (const decision of ["approve", "reject"]) {
      const res = await actionsRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: { decision } }), p({ id: convId, actionId: staleActionId }));
      assert.equal(res.status, 404);
      assert.match((await res.json()).error, /cleared/);
    }
    assert.equal(await prisma.task.count({ where: { title: "Bump deps" } }), 0);

    // An action row left from an earlier generation (e.g. written by a turn racing the
    // clear) is refused as well, and never executed.
    const conv = await prisma.assistantConversation.findUnique({ where: { id: convId } });
    const stale = await prisma.assistantAction.create({
      data: {
        conversationId: convId,
        generation: conv.generation - 1,
        toolUseId: "tu_stale",
        toolName: "create_tasks",
        input: JSON.stringify({ tasks: [{ title: "Bump deps", description: "x", repos: [REPOS[0].url] }] }),
        summary: JSON.stringify({ title: "Create 1 task", lines: [], destructive: false, count: 1 }),
      },
    });
    const res = await actionsRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: { decision: "approve" } }), p({ id: convId, actionId: stale.id }));
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /cleared/);
    assert.equal((await prisma.assistantAction.findUnique({ where: { id: stale.id } })).status, "pending");
    assert.equal(await prisma.task.count({ where: { title: "Bump deps" } }), 0);
    await prisma.assistantAction.delete({ where: { id: stale.id } });
  });

  it("doesn't send the cleared messages to the model as context", async () => {
    replies.push((body) => {
      assert.equal(body.messages.length, 1, "only the new message");
      const sentText = JSON.stringify(body.messages);
      assert.doesNotMatch(sentText, /PINEAPPLE|SECRET PLAN|tu_clear_bulk|awaiting_confirmation/);
      assert.equal(userBlocks(body).at(-1).text, "What word did I ask you to remember?");
      return [{ type: "text", text: "You haven't asked me to remember anything." }];
    });
    const ev = await events(await send("What word did I ask you to remember?"));
    assert.ok(!ev.some((e) => e.type === "error"), JSON.stringify(ev));
    assert.ok(ev.some((e) => e.type === "done"));
    const row = await prisma.assistantConversation.findUnique({ where: { id: convId } });
    assert.doesNotMatch(row.messages, /PINEAPPLE/);
    // The first message after a clear names the conversation again.
    assert.equal(row.title, "What word did I ask you to remember?");
  });

  it("cancels a reply in flight: nothing it would still say or do reaches the cleared chat", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const seen = requests.length;
    replies.push(async () => {
      await gate;
      return [
        { type: "text", text: "LATE REPLY" },
        { type: "tool_use", id: "tu_late", name: "create_tasks", input: { template: { title: "Late task", description: "Late in {repo}." }, repositories: "all" } },
      ];
    });
    const streaming = send("Start something slow").then(events);
    for (let i = 0; i < 200 && requests.length === seen; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(requests.length, seen + 1, "the model is answering");
    const { isAssistantBusy } = await import("../assistant-runtime");
    assert.ok(isAssistantBusy(convId));

    const res = await clear();
    assert.equal(res.status, 200);
    assert.ok(!isAssistantBusy(convId), "the turn let go of the conversation before the clear returned");
    release();

    const ev = await streaming;
    assert.ok(!ev.some((e) => e.type === "done" || e.type === "confirmation_required" || e.type === "tool_call"), JSON.stringify(ev));
    // Give the fake model time to answer the (aborted) request, then check nothing landed.
    await new Promise((r) => setTimeout(r, 50));
    const row = await prisma.assistantConversation.findUnique({ where: { id: convId } });
    assert.equal(row.messages, "[]");
    assert.equal(await prisma.assistantAction.count({ where: { conversationId: convId } }), 0);
    assert.equal(await prisma.task.count({ where: { title: "Late task" } }), 0);

    // The conversation works normally afterwards, from an empty history.
    replies.push((body) => {
      assert.equal(body.messages.length, 1);
      assert.doesNotMatch(JSON.stringify(body.messages), /Start something slow|LATE REPLY/);
      return [{ type: "text", text: "Fresh start." }];
    });
    const fresh = await events(await send("Hello again"));
    assert.ok(fresh.some((e) => e.type === "done"), JSON.stringify(fresh));
  });
});

describe("starting a chat from Home with the composer's provider, model and effort", () => {
  it("the first message runs on the picked connection, model and effort, and the chat keeps them", async () => {
    const { assistantHrefFor, assistantMessageFor, homeModelChoice, homePromptFromParams } = await import("../shell");
    const { chatMessageBody } = await import("../assistant-chat");
    // A second, non-default connection: "Auto" would never pick it.
    const second = await prisma.aIProvider.create({
      data: { name: "Second Anthropic", type: "api", isDefault: false, isEnabled: true, apiKey: "sk-second", baseUrl, model: "claude-opus-5-5" },
    });
    try {
      // Home → /chat?q=…&provider=…&model=…&effort=… → the chat's first message, as ChatApp sends it.
      const href = assistantHrefFor({ text: "Plan the release", providerId: second.id, model: "claude-sonnet-5-5", effort: "high" });
      const params = new URLSearchParams(href.split("?")[1]);
      const body = chatMessageBody(assistantMessageFor(homePromptFromParams(params)!), [], homeModelChoice(params));

      const created = await conversationsRoute.POST(request("/api/assistant/conversations", { method: "POST", token: tokenA, json: {} }));
      const convId = (await created.json()).id;
      const calls: { model?: string; output_config?: { effort?: string } }[] = [];
      replies.push((b) => {
        calls.push(b);
        return [{ type: "text", text: "Planned." }];
      });
      const res = await messagesRoute.POST(request(`/x`, { method: "POST", token: tokenA, json: body }), p({ id: convId }));
      assert.equal(res.status, 200);
      assert.ok((await events(res)).some((e) => e.type === "done"));
      assert.equal(calls.length, 1, "the model was called once");
      assert.equal(calls[0].model, "claude-sonnet-5-5");
      assert.equal(calls[0].output_config?.effort, "high");

      // The conversation remembers the picks, so the chat's reply box shows them when reopened.
      const detail = await (await conversationRoute.GET(request(`/x`, { token: tokenA }), p({ id: convId }))).json();
      assert.equal(detail.providerId, second.id);
      assert.equal(detail.model, "claude-sonnet-5-5");
      assert.equal(detail.effort, "high");
    } finally {
      await prisma.aIProvider.delete({ where: { id: second.id } });
    }
  });
});
