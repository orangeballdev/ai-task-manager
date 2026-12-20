// Repo memory against a throwaway database: the toggle, budgeted selection for a task,
// injection bookkeeping, consolidation + cap on save, and the service layer behind the
// Repositories page, /api/v1/repos/memory and the MCP memory tools.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-repo-memory-");

type Store = typeof import("../repo-memory-store");
let store: Store;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let upsertSavedRepo: typeof import("../repos").upsertSavedRepo;
let config: McpServerConfig<unknown>;
let nextId = 1;

const URL = "https://github.com/acme/api.git";
const SSH = "git@github.com:acme/api.git";

async function call(name: string, args: Record<string, unknown>, access: "read" | "write" = "write") {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access, ctx: {} },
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
  store = await import("../repo-memory-store");
  prisma = (await import("../db")).prisma;
  upsertSavedRepo = (await import("../repos")).upsertSavedRepo;
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.memory.deleteMany({});
  await prisma.task.deleteMany({});
  await prisma.setting.deleteMany({ where: { key: { in: ["saved_repo_presets", "repo_memory_token_budget"] } } });
  await upsertSavedRepo({ url: URL });
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

const task = (over: Partial<{ title: string; description: string; repos: { url: string }[] }> = {}) => ({
  id: "t1", title: "Add tests", description: "Add unit tests for the parser", repos: [{ url: URL }], ...over,
});

describe("injection", () => {
  it("selects the repo's lessons (SSH and HTTPS share them) within the budget", async () => {
    await store.addRepoMemory({ url: URL, text: "Run pnpm test before committing.", category: "build/test" });
    await store.addRepoMemory({ url: SSH, text: "UI uses shadcn/ui; don't add MUI.", category: "dependencies" });
    const sel = await store.selectLessonsForTask(task({ repos: [{ url: SSH }] }));
    assert.equal(sel.ids.length, 2);
    assert.equal(sel.budget, 400);
    assert.ok(sel.tokens > 0 && sel.tokens <= sel.budget);
    assert.match(sel.section, /Repo lessons/);
  });

  it("toggle off means zero injection", async () => {
    await store.addRepoMemory({ url: URL, text: "Run pnpm test before committing.", category: "build/test", pinned: true });
    await upsertSavedRepo({ url: URL, memoryEnabled: false });
    const sel = await store.selectLessonsForTask(task());
    assert.deepEqual([sel.section, sel.ids, sel.tokens], ["", [], 0]);
  });

  it("a zero budget, an unsaved repo, or no repos inject nothing", async () => {
    await store.addRepoMemory({ url: URL, text: "Run pnpm test before committing." });
    assert.equal((await store.selectLessonsForTask(task({ repos: [{ url: "https://github.com/acme/other.git" }] }))).ids.length, 0);
    assert.equal((await store.selectLessonsForTask(task({ repos: [] }))).ids.length, 0);
    await store.setMemoryTokenBudget(0);
    assert.equal((await store.selectLessonsForTask(task())).ids.length, 0);
  });

  it("never exceeds a small budget even with many pinned lessons", async () => {
    for (let i = 0; i < 20; i++) {
      await store.addRepoMemory({ url: URL, text: `Pinned lesson number ${i} about module area ${i}.`, pinned: true });
    }
    await store.setMemoryTokenBudget(60);
    const sel = await store.selectLessonsForTask(task());
    assert.ok(sel.ids.length > 0);
    assert.ok(sel.tokens <= 60, String(sel.tokens));
  });

  it("recordInjection stores tokens + ids on the task and marks the lessons used", async () => {
    const added = await store.addRepoMemory({ url: URL, text: "Run pnpm test before committing." });
    assert.ok(added.ok);
    await prisma.task.create({ data: { id: "t1", title: "x", description: "y" } });
    const sel = await store.selectLessonsForTask(task());
    await store.recordInjection("t1", sel);
    const t = await prisma.task.findUnique({ where: { id: "t1" } });
    assert.equal(t.memoryTokens, sel.tokens);
    assert.deepEqual(JSON.parse(t.memoryLessonIds), sel.ids);
    const m = await prisma.memory.findUnique({ where: { id: added.value.id } });
    assert.equal(m.useCount, 1);
    assert.ok(m.lastUsedAt);
  });
});

describe("saving extracted lessons", () => {
  it("merges near-duplicates, adds new ones, and archives over the cap", async () => {
    const key = store.repoMemoryKey(URL);
    const first = await store.saveExtractedLessons(key, [{ text: "Run pnpm lint before committing.", category: "build/test" }], "t1");
    assert.equal(first.added.length, 1);
    const again = await store.saveExtractedLessons(key, [{ text: "Always run pnpm lint before committing", category: "build/test" }], "t2");
    assert.deepEqual(again.added, []);
    assert.deepEqual(again.merged, first.added);
    const row = await prisma.memory.findUnique({ where: { id: first.added[0] } });
    assert.equal(row.confidence, 0.65);
    assert.deepEqual(JSON.parse(row.sourceTaskIds), ["t1", "t2"]);

    for (let i = 0; i < 35; i++) {
      await store.saveExtractedLessons(key, [{ text: `Use tool${i}a with flag${i}b inside module${i}c.`, category: "style" }], `x${i}`);
    }
    assert.equal(await prisma.memory.count({ where: { scopeKey: key, status: "active" } }), 30);
    assert.ok((await prisma.memory.count({ where: { scopeKey: key, status: "archived" } })) >= 6);
  });
});

describe("service layer + MCP", () => {
  it("validates text length, category, and unknown repos", async () => {
    const long = await store.addRepoMemory({ url: URL, text: "x".repeat(200) });
    assert.equal(long.ok, false);
    const badCat = await store.addRepoMemory({ url: URL, text: "Run lint first please.", category: "nope" });
    assert.equal(badCat.ok, false);
    const unknown = await store.listRepoMemory("https://github.com/acme/none.git");
    assert.ok(!unknown.ok && unknown.status === 404);
  });

  it("list / add / update / delete through the MCP tools", async () => {
    const added = await call("add_repo_memory", { url: URL, text: "UI uses shadcn/ui; don't add MUI.", category: "dependencies" });
    assert.equal(added.isError, false, added.text);
    const id = added.data.lesson.id;
    assert.equal(added.data.lesson.source, "user");

    const pinned = await call("update_repo_memory", { id, pinned: true });
    assert.equal(pinned.data.lesson.pinned, true);
    const archived = await call("update_repo_memory", { id, status: "archived" });
    assert.equal(archived.data.lesson.status, "archived");

    const listed = await call("list_repo_memory", { url: SSH }, "read");
    assert.equal(listed.data.lessons.length, 0);
    const all = await call("list_repo_memory", { url: SSH, includeArchived: true }, "read");
    assert.equal(all.data.lessons.length, 1);
    assert.equal(all.data.repo.memoryEnabled, true);

    const denied = await call("delete_repo_memory", { id }, "read");
    assert.equal(denied.isError, true);
    const deleted = await call("delete_repo_memory", { id });
    assert.equal(deleted.isError, false, deleted.text);
    assert.equal(await prisma.memory.count(), 0);
  });
});
