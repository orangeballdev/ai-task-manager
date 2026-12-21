// Recent and its pins through the MCP server against a throwaway database: list_recent (pinned
// first, the status word / needs-you / context / preview fields, pinnedOnly and limit),
// pin_item and unpin_item (idempotent, per user, unknown tasks and recurring templates refused),
// read-only tokens, the one-time import of a browser's localStorage pins and pins going away
// with their task. Same service layer (src/lib/recent-store.ts) as the Home grid and /api/v1/recent.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-recent-mcp-");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let config: McpServerConfig<unknown>;
let nextId = 1;

async function rpc(method: string, params: Record<string, unknown>, access: "read" | "write" = "write", ctx: Record<string, unknown> = {}) {
  return handleMcpMessage({ jsonrpc: "2.0", id: nextId++, method, params }, config, { access, ctx });
}

async function call(name: string, args: Record<string, unknown>, ctx: Record<string, unknown> = {}, access: "read" | "write" = "write") {
  const res = await rpc("tools/call", { name, arguments: args }, access, ctx);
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

let minute = 0;
/** Tasks created later are "updated" later, so the newest task is listed first. */
async function newTask(data: Record<string, unknown> = {}) {
  minute += 1;
  return prisma.task.create({ data: { title: `Task ${minute}`, description: "Do it", updatedAt: new Date(Date.UTC(2026, 11, 21, 8, minute)), ...data } });
}

const ids = (items: { taskId: string }[]) => items.map((i) => i.taskId);

before(async () => {
  prisma = (await import("../db")).prisma;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.recentPin.deleteMany({});
  await prisma.file.deleteMany({});
  await prisma.taskRepo.deleteMany({});
  await prisma.task.deleteMany({});
  minute = 0;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("list_recent", () => {
  it("lists the latest tasks with what the sidebar row and Home card show", async () => {
    const review = await newTask({ title: "Document billing", status: "completed", reviewStatus: "in_review", prUrl: "https://github.com/acme/api/pull/7", prNumber: 7 });
    await prisma.taskRepo.create({ data: { taskId: review.id, url: "https://github.com/acme/api.git", alias: "api", branch: "develop" } });
    const design = await newTask({ title: "Landing page", workload: "design", status: "running" });
    await prisma.file.create({ data: { name: "index.html", mimeType: "text/html", size: 10, taskId: design.id, content: "<h1>Hi</h1>" } });
    const waiting = await newTask({ title: "Ship it", status: "awaiting_approval" });
    await newTask({ title: "Template", isRecurringTemplate: true, cronExpression: "0 9 * * *" });

    const r = await call("list_recent", {});
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(ids(r.data.items), [waiting.id, design.id, review.id], "newest first, recurring templates left out");
    assert.equal(r.data.pinnedCount, 0);

    const [w, d, rv] = r.data.items;
    assert.equal(w.statusLabel, "Needs you");
    assert.equal(w.tone, "needs");
    assert.equal(w.needsYou, true);
    assert.equal(w.context, "coding");
    assert.equal(w.contextIsRepo, false);
    assert.equal(w.previewType, "placeholder");

    assert.equal(d.workload, "design");
    assert.equal(d.status, "running");
    assert.equal(d.statusLabel, "Running");
    assert.equal(d.needsYou, false);
    assert.equal(d.context, "design");
    assert.equal(d.previewType, "html");

    assert.equal(rv.statusLabel, "In review");
    assert.equal(rv.tone, "review");
    assert.equal(rv.needsYou, true, "In Review with no decision yet needs you");
    assert.equal(rv.context, "api");
    assert.equal(rv.contextIsRepo, true);
    assert.equal(rv.previewType, "pr");
    assert.equal(rv.pinned, false);
    assert.equal(rv.pinnedAt, null);
    assert.equal(rv.updatedAt, review.updatedAt.toISOString());
  });

  it("puts pinned tasks first (newest pin first), honours limit and pinnedOnly, and validates", async () => {
    const a = await newTask();
    const b = await newTask();
    const c = await newTask();
    const d = await newTask();

    assert.equal((await call("pin_item", { taskId: a.id })).isError, false);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await call("pin_item", { taskId: b.id })).isError, false);

    const all = await call("list_recent", {});
    assert.deepEqual(ids(all.data.items), [b.id, a.id, d.id, c.id]);
    assert.deepEqual(all.data.items.map((i: { pinned: boolean }) => i.pinned), [true, true, false, false]);
    assert.equal(typeof all.data.items[0].pinnedAt, "string");
    assert.equal(all.data.pinnedCount, 2);

    assert.deepEqual(ids((await call("list_recent", { limit: 3 })).data.items), [b.id, a.id, d.id]);
    assert.deepEqual(ids((await call("list_recent", { pinnedOnly: true })).data.items), [b.id, a.id]);
    assert.deepEqual(ids((await call("list_recent", { pinnedOnly: true, limit: 1 })).data.items), [b.id]);

    const bad = await call("list_recent", { limit: 0 });
    assert.equal(bad.isError, true);
  });

  it("works with a read-only token, which doesn't see the pin tools", async () => {
    await newTask();
    assert.equal((await call("list_recent", {}, {}, "read")).isError, false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const list = (await rpc("tools/list", {}, "read")) as any;
    const names: string[] = list.result.tools.map((t: { name: string }) => t.name);
    assert.ok(names.includes("list_recent"));
    assert.ok(!names.includes("pin_item"));
    assert.ok(!names.includes("unpin_item"));
    assert.equal((await call("pin_item", { taskId: "x" }, {}, "read")).isError, true);
  });
});

describe("pin_item and unpin_item", () => {
  it("pins and unpins idempotently", async () => {
    const t = await newTask({ title: "Keep me" });
    const first = await call("pin_item", { taskId: t.id });
    assert.equal(first.isError, false, first.text);
    assert.equal(first.data.taskId, t.id);
    assert.equal(first.data.title, "Keep me");
    assert.equal(first.data.pinned, true);
    const again = await call("pin_item", { taskId: t.id });
    assert.equal(again.data.pinnedAt, first.data.pinnedAt, "re-pinning keeps the original time");
    assert.equal(await prisma.recentPin.count(), 1);

    const off = await call("unpin_item", { taskId: t.id });
    assert.equal(off.isError, false, off.text);
    assert.deepEqual(off.data, { taskId: t.id, title: "Keep me", pinned: false, pinnedAt: null });
    assert.equal(await prisma.recentPin.count(), 0);
    assert.equal((await call("unpin_item", { taskId: t.id })).isError, false, "unpinning twice is fine");
  });

  it("refuses unknown tasks, a missing id and recurring templates", async () => {
    const missing = await call("pin_item", { taskId: "nope" });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /not found/);
    assert.equal((await call("unpin_item", { taskId: "nope" })).isError, true);
    assert.equal((await call("pin_item", {})).isError, true);
    const tpl = await newTask({ isRecurringTemplate: true, cronExpression: "0 9 * * *" });
    const r = await call("pin_item", { taskId: tpl.id });
    assert.equal(r.isError, true);
    assert.match(r.text, /Recurring templates/);
  });

  it("keeps pins per user: the assistant's signed-in user vs the shared local pins of MCP tokens", async () => {
    const t = await newTask();
    const u = await newTask();
    await call("pin_item", { taskId: t.id }, { createdByUserId: "user-a" });
    await call("pin_item", { taskId: u.id });

    const mine = await call("list_recent", { pinnedOnly: true }, { createdByUserId: "user-a" });
    assert.deepEqual(ids(mine.data.items), [t.id]);
    const local = await call("list_recent", { pinnedOnly: true });
    assert.deepEqual(ids(local.data.items), [u.id]);
    const other = await call("list_recent", { pinnedOnly: true }, { createdByUserId: "user-b" });
    assert.deepEqual(other.data.items, []);

    await call("unpin_item", { taskId: t.id }, { createdByUserId: "user-b" });
    assert.equal((await call("list_recent", { pinnedOnly: true }, { createdByUserId: "user-a" })).data.items.length, 1, "another user can't unpin mine");
  });

  it("drops a task's pins when the task is deleted", async () => {
    const t = await newTask();
    await call("pin_item", { taskId: t.id });
    await prisma.task.delete({ where: { id: t.id } });
    assert.equal(await prisma.recentPin.count(), 0);
    assert.deepEqual((await call("list_recent", { pinnedOnly: true })).data.items, []);
  });
});

describe("importing a browser's localStorage pins", () => {
  it("imports them below existing pins, in order, skipping unknown and already-pinned tasks", async () => {
    const { importRecentPins } = await import("../recent-store");
    const a = await newTask();
    const b = await newTask();
    const c = await newTask();
    await call("pin_item", { taskId: c.id }, { createdByUserId: "u1" });

    const r = await importRecentPins("u1", [a.id, "gone", c.id, b.id, a.id]);
    assert.ok(r.ok);
    assert.deepEqual(r.ok && r.value.imported, [a.id, b.id]);
    const list = await call("list_recent", { pinnedOnly: true }, { createdByUserId: "u1" });
    assert.deepEqual(ids(list.data.items), [c.id, a.id, b.id]);

    const bad = await importRecentPins("u1", "nope");
    assert.equal(bad.ok, false);
  });
});
