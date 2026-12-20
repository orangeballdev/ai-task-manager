// Chat history management through the real route handlers (src/app/api/assistant/
// conversations + settings) on a throwaway database: deleting one chat, all chats and
// chats older than a cutoff — only the caller's, with their messages, actions,
// attachment rows and files — and the per-user auto-delete setting applied on list load.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-chat-history-");
const attachmentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-chat-history-files-"));
process.env.ATTACHMENTS_PATH = attachmentsDir;

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let NextRequestCtor: typeof import("next/server").NextRequest;
let conversationsRoute: typeof import("../../app/api/assistant/conversations/route");
let conversationRoute: typeof import("../../app/api/assistant/conversations/[id]/route");
let settingsRoute: typeof import("../../app/api/assistant/settings/route");
/* eslint-enable @typescript-eslint/no-explicit-any */

const DAY = 24 * 60 * 60 * 1000;
let tokenA = "";
let tokenB = "";
let userA = "";
let userB = "";

function request(url: string, init: { method?: string; token?: string; json?: unknown } = {}) {
  const headers: Record<string, string> = { host: "tasks.example.com" };
  if (init.token) headers.cookie = `tm_session=${init.token}`;
  let body: string | undefined;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  return new NextRequestCtor(`http://tasks.example.com${url}`, { method: init.method ?? "GET", headers, body });
}

const p = <T extends object>(v: T) => ({ params: Promise.resolve(v) });

/** A conversation with history, a pending action and an attached file, last active `ageDays` ago. */
async function seedConversation(userId: string, title: string, ageDays: number): Promise<string> {
  const c = await prisma.assistantConversation.create({
    data: { createdByUserId: userId, title, messages: JSON.stringify([{ role: "user", content: `hello from ${title}` }]) },
  });
  await prisma.assistantAction.create({
    data: { conversationId: c.id, toolUseId: `tu_${c.id}`, toolName: "delete_task", input: "{}", summary: "{}" },
  });
  const att = await prisma.assistantAttachment.create({
    data: { conversationId: c.id, createdByUserId: userId, name: "a.txt", mimeType: "text/plain", kind: "text", size: 2 },
  });
  const dir = path.join(attachmentsDir, "assistant", c.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, att.id), "hi");
  await prisma.assistantConversation.updateMany({ where: { id: c.id }, data: { updatedAt: new Date(Date.now() - ageDays * DAY) } });
  return c.id;
}

async function remaining(userId: string): Promise<string[]> {
  const rows = await prisma.assistantConversation.findMany({ where: { createdByUserId: userId }, orderBy: { title: "asc" }, select: { title: true } });
  return rows.map((r: { title: string }) => r.title);
}

/** No action or attachment row (or file folder) outlives its conversation. */
async function assertNoOrphans() {
  const ids = new Set((await prisma.assistantConversation.findMany({ select: { id: true } })).map((r: { id: string }) => r.id));
  for (const a of await prisma.assistantAction.findMany()) assert.ok(ids.has(a.conversationId), `orphan action ${a.id}`);
  for (const a of await prisma.assistantAttachment.findMany()) assert.ok(ids.has(a.conversationId), `orphan attachment ${a.id}`);
  const root = path.join(attachmentsDir, "assistant");
  if (fs.existsSync(root)) for (const dir of fs.readdirSync(root)) assert.ok(ids.has(dir), `orphan files for ${dir}`);
}

before(async () => {
  prisma = (await import("../db")).prisma;
  NextRequestCtor = (await import("next/server")).NextRequest;
  conversationsRoute = await import("../../app/api/assistant/conversations/route");
  conversationRoute = await import("../../app/api/assistant/conversations/[id]/route");
  settingsRoute = await import("../../app/api/assistant/settings/route");
  const { createSession } = await import("../auth/session");
  const a = await prisma.user.create({ data: { email: "a@example.com" } });
  const b = await prisma.user.create({ data: { email: "b@example.com" } });
  userA = a.id;
  userB = b.id;
  const noHeaders = { get: () => null };
  tokenA = (await createSession(a.id, "password", noHeaders)).token;
  tokenB = (await createSession(b.id, "password", noHeaders)).token;
});

after(async () => {
  await prisma.$disconnect();
  tmp.cleanup();
  fs.rmSync(attachmentsDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await prisma.assistantConversation.deleteMany({});
  await prisma.assistantAction.deleteMany({});
  await prisma.assistantAttachment.deleteMany({});
  await prisma.setting.deleteMany({});
  fs.rmSync(path.join(attachmentsDir, "assistant"), { recursive: true, force: true });
  await seedConversation(userA, "a-today", 0);
  await seedConversation(userA, "a-10d", 10);
  await seedConversation(userA, "a-40d", 40);
  await seedConversation(userA, "a-100d", 100);
  await seedConversation(userB, "b-today", 0);
  await seedConversation(userB, "b-100d", 100);
});

describe("deleting chats", () => {
  it("deletes one chat with its messages, actions and files", async () => {
    const id = (await prisma.assistantConversation.findFirst({ where: { title: "a-10d" } })).id;
    const res = await conversationRoute.DELETE(request("/x", { method: "DELETE", token: tokenA }), p({ id }));
    assert.equal(res.status, 200);
    assert.deepEqual(await remaining(userA), ["a-100d", "a-40d", "a-today"]);
    assert.equal(await prisma.assistantAction.count({ where: { conversationId: id } }), 0);
    assert.equal(await prisma.assistantAttachment.count({ where: { conversationId: id } }), 0);
    assert.ok(!fs.existsSync(path.join(attachmentsDir, "assistant", id)));
    await assertNoOrphans();
  });

  it("won't delete another user's chat", async () => {
    const id = (await prisma.assistantConversation.findFirst({ where: { title: "b-today" } })).id;
    const res = await conversationRoute.DELETE(request("/x", { method: "DELETE", token: tokenA }), p({ id }));
    assert.equal(res.status, 404);
    assert.deepEqual(await remaining(userB), ["b-100d", "b-today"]);
  });

  it("deletes all of the caller's chats, and only theirs", async () => {
    const res = await conversationsRoute.DELETE(request("/api/assistant/conversations", { method: "DELETE", token: tokenA, json: { all: true } }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.deleted, 4);
    assert.equal(body.ids.length, 4);
    assert.deepEqual(await remaining(userA), []);
    assert.deepEqual(await remaining(userB), ["b-100d", "b-today"]);
    assert.equal(await prisma.assistantAction.count(), 2);
    assert.equal(await prisma.assistantAttachment.count(), 2);
    await assertNoOrphans();
  });

  it("deletes the caller's chats older than N days", async () => {
    const res = await conversationsRoute.DELETE(request("/api/assistant/conversations", { method: "DELETE", token: tokenA, json: { olderThanDays: 30 } }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).deleted, 2);
    assert.deepEqual(await remaining(userA), ["a-10d", "a-today"]);
    assert.deepEqual(await remaining(userB), ["b-100d", "b-today"]);
    await assertNoOrphans();
  });

  it("deletes the caller's chats last active before a date", async () => {
    const before = new Date(Date.now() - 7 * DAY).toISOString();
    const res = await conversationsRoute.DELETE(request("/api/assistant/conversations", { method: "DELETE", token: tokenA, json: { before } }));
    assert.equal((await res.json()).deleted, 3);
    assert.deepEqual(await remaining(userA), ["a-today"]);
    await assertNoOrphans();
  });

  it("refuses a bulk delete without a scope", async () => {
    for (const json of [undefined, {}, { all: false }, { olderThanDays: 0 }, { all: true, olderThanDays: 7 }]) {
      const res = await conversationsRoute.DELETE(request("/api/assistant/conversations", { method: "DELETE", token: tokenA, json }));
      assert.equal(res.status, 400, JSON.stringify(json));
    }
    assert.equal((await remaining(userA)).length, 4);
  });

  it("lists what's left right after a deletion", async () => {
    await conversationsRoute.DELETE(request("/api/assistant/conversations", { method: "DELETE", token: tokenA, json: { olderThanDays: 7 } }));
    const res = await conversationsRoute.GET(request("/api/assistant/conversations", { token: tokenA }));
    const body = await res.json();
    assert.deepEqual(body.conversations.map((c: { title: string }) => c.title), ["a-today"]);
  });
});

describe("auto-delete setting", () => {
  it("defaults to never and deletes nothing on list load", async () => {
    const got = await (await settingsRoute.GET(request("/api/assistant/settings", { token: tokenA }))).json();
    assert.equal(got.autoDeleteDays, null);
    const body = await (await conversationsRoute.GET(request("/api/assistant/conversations", { token: tokenA }))).json();
    assert.equal(body.autoDeleteDays, null);
    assert.equal(body.autoDeleted, 0);
    assert.equal(body.conversations.length, 4);
  });

  it("is saved per user, applied at once and again whenever the list loads", async () => {
    const put = await settingsRoute.PUT(request("/api/assistant/settings", { method: "PUT", token: tokenA, json: { autoDeleteDays: 30 } }));
    assert.equal(put.status, 200);
    const saved = await put.json();
    assert.equal(saved.autoDeleteDays, 30);
    assert.equal(saved.autoDeleted, 2);
    assert.equal(saved.autoDeletedIds.length, 2);
    assert.deepEqual(await remaining(userA), ["a-10d", "a-today"]);
    // Another user's chats and setting are untouched.
    assert.deepEqual(await remaining(userB), ["b-100d", "b-today"]);
    assert.equal((await (await settingsRoute.GET(request("/api/assistant/settings", { token: tokenB }))).json()).autoDeleteDays, null);

    // A chat that ages past the limit goes on the next list load.
    const id = (await prisma.assistantConversation.findFirst({ where: { title: "a-10d" } })).id;
    await prisma.assistantConversation.updateMany({ where: { id }, data: { updatedAt: new Date(Date.now() - 31 * DAY) } });
    const body = await (await conversationsRoute.GET(request("/api/assistant/conversations", { token: tokenA }))).json();
    assert.equal(body.autoDeleteDays, 30);
    assert.equal(body.autoDeleted, 1);
    assert.deepEqual(body.autoDeletedIds, [id]);
    assert.deepEqual(body.conversations.map((c: { title: string }) => c.title), ["a-today"]);
    await assertNoOrphans();
  });

  it("can be turned back off, and rejects junk", async () => {
    await settingsRoute.PUT(request("/api/assistant/settings", { method: "PUT", token: tokenA, json: { autoDeleteDays: 90 } }));
    const off = await settingsRoute.PUT(request("/api/assistant/settings", { method: "PUT", token: tokenA, json: { autoDeleteDays: null } }));
    assert.deepEqual(await off.json(), { autoDeleteDays: null, autoDeleted: 0, autoDeletedIds: [] });
    assert.equal(await prisma.setting.count({ where: { key: { startsWith: "chat_auto_delete_days" } } }), 0);
    for (const autoDeleteDays of [-1, 1.5, "soon", undefined]) {
      const res = await settingsRoute.PUT(request("/api/assistant/settings", { method: "PUT", token: tokenA, json: { autoDeleteDays } }));
      assert.equal(res.status, 400, String(autoDeleteDays));
    }
    assert.deepEqual(await remaining(userA), ["a-10d", "a-40d", "a-today"]); // 90 days removed a-100d only
  });
});
