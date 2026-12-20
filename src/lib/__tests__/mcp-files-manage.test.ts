// MCP delete_file and move_file (src/lib/files-manage-store.ts) through the real JSON-RPC
// dispatcher and a throwaway database: deleting by id and by path, empty and non-empty folders,
// recursive deletes, the refusals for protected and system entries, and renaming/moving.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-mcp-files-manage-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.TOOLS_PATH = path.join(tmp.dir, "tools");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let config: McpServerConfig<any>;
let nextId = 1;

async function call(name: string, args: Record<string, unknown>, access: "read" | "write" = "write") {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access, ctx: { tokenId: "t", tokenName: "test", origin: "https://tasks.example.com" } },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text = result.content?.[0]?.text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = result.structuredContent ?? (text ? safeJson(text) : result);
  return { isError: Boolean(result.isError) || "code" in result, data, text: String(text ?? "") };
}
function safeJson(text: string) {
  try { return JSON.parse(text); } catch { return text; }
}

async function folder(name: string, parentId: string | null = null, extra: Record<string, unknown> = {}) {
  return prisma.file.create({ data: { name, isFolder: true, parentId, ...extra } });
}
async function file(name: string, parentId: string | null = null, extra: Record<string, unknown> = {}) {
  return prisma.file.create({ data: { name, parentId, content: "x", size: 1, ...extra } });
}
async function exists(id: string) {
  return (await prisma.file.findUnique({ where: { id } })) !== null;
}

before(async () => {
  const { MCP_TOOLS, MCP_PROMPTS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS, prompts: MCP_PROMPTS, instructions: "test" };
  prisma = (await import("../db")).prisma;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("MCP delete_file", () => {
  it("is a write tool, hidden from read-only tokens, and says deletion is permanent", async () => {
    const list = async (access: "read" | "write") =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((await handleMcpMessage({ jsonrpc: "2.0", id: 0, method: "tools/list" }, config, { access, ctx: {} })) as any).result.tools;
    assert.ok(!(await list("read")).some((t: { name: string }) => t.name === "delete_file" || t.name === "move_file"));
    const tool = (await list("write")).find((t: { name: string }) => t.name === "delete_file");
    assert.ok(tool);
    assert.match(tool.description, /PERMANENTLY/);
    assert.match(tool.description, /confirm with the user/);
    assert.equal(tool.annotations.destructiveHint, true);
    const denied = await call("delete_file", { path: "anything" }, "read");
    assert.equal(denied.isError, true);
  });

  it("deletes a file by id", async () => {
    const f = await file("by-id.txt");
    const r = await call("delete_file", { id: f.id });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.type, "file");
    assert.equal(r.data.deletedCount, 1);
    assert.deepEqual(r.data.deletedPaths, ["by-id.txt"]);
    assert.equal(await exists(f.id), false);
  });

  it("deletes a file by path", async () => {
    const docs = await folder("Docs");
    const f = await file("old.md", docs.id);
    const keep = await file("keep.md", docs.id);
    const r = await call("delete_file", { path: "Docs/old.md" });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.deletedPaths, ["Docs/old.md"]);
    assert.equal(await exists(f.id), false);
    assert.equal(await exists(keep.id), true);
  });

  it("deletes an empty folder", async () => {
    const top = await folder("Florida 2026");
    const sub = await folder("Mantees", top.id);
    const raw = await folder("raw", sub.id);
    const r = await call("delete_file", { path: "Florida 2026/Mantees/raw" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.type, "folder");
    assert.equal(r.data.deletedCount, 1);
    assert.equal(await exists(raw.id), false);
    assert.equal(await exists(sub.id), true);
  });

  it("refuses a non-empty folder without recursive, and deletes it all with recursive", async () => {
    const shoot = await folder("Shoot");
    const day1 = await folder("Day 1", shoot.id);
    const clip = await file("clip.mp4", day1.id);
    const notes = await file("notes.txt", shoot.id);

    const refused = await call("delete_file", { path: "Shoot" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /isn't empty/);
    assert.match(refused.text, /recursive: true/);
    for (const id of [shoot.id, day1.id, clip.id, notes.id]) assert.equal(await exists(id), true);

    const r = await call("delete_file", { path: "Shoot", recursive: true });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.deletedCount, 4);
    assert.deepEqual(r.data.deletedPaths, ["Shoot", "Shoot/Day 1", "Shoot/notes.txt", "Shoot/Day 1/clip.mp4"]);
    for (const id of [shoot.id, day1.id, clip.id, notes.id]) assert.equal(await exists(id), false);
  });

  it("refuses protected items and folders holding one, even with recursive", async () => {
    const p = await file("contract.pdf", null, { protected: true });
    const r1 = await call("delete_file", { id: p.id });
    assert.equal(r1.isError, true);
    assert.match(r1.text, /protected/);
    assert.equal(await exists(p.id), true);

    const archive = await folder("Archive");
    const deep = await folder("2025", archive.id);
    const kept = await file("keep.md", deep.id, { protected: true });
    const r2 = await call("delete_file", { path: "Archive", recursive: true });
    assert.equal(r2.isError, true);
    assert.match(r2.text, /Archive\/2025\/keep\.md/);
    assert.equal(await exists(archive.id), true);
    assert.equal(await exists(kept.id), true);

    const pf = await folder("Locked", null, { protected: true });
    const r3 = await call("delete_file", { path: "Locked" });
    assert.equal(r3.isError, true);
    assert.equal(await exists(pf.id), true);
  });

  it("refuses the top level and the system folders", async () => {
    for (const args of [
      { path: "Task outputs" },
      { id: "task-outputs" },
      { path: "Agent tools" },
      { id: "agent-tools" },
      { path: "Agent tools/Library" },
      { id: "agent-tools-library" },
      { path: "/" },
    ]) {
      const r = await call("delete_file", { ...args, recursive: true });
      assert.equal(r.isError, true, JSON.stringify(args));
    }
    const none = await call("delete_file", {});
    assert.equal(none.isError, true);
    assert.match(none.text, /'id' or a 'path'/);
  });

  it("refuses Agent tools packages but deletes a Library file", async () => {
    await prisma.setting.create({
      data: {
        key: "agent_packages",
        value: JSON.stringify({ "pip-demucs": { kind: "pip", spec: "demucs==4.0.1", name: "demucs", reason: "r", taskId: null, requestedAt: "2026-01-01T00:00:00.000Z" } }),
      },
    });
    const pkg = await call("delete_file", { id: "agent-tools:package:pip-demucs" });
    assert.equal(pkg.isError, true, pkg.text);
    assert.match(pkg.text, /not a file/);

    const lib = await prisma.libraryFile.create({ data: { name: "brand.md", description: "Brand", size: 3 } });
    const dir = path.join(process.env.ATTACHMENTS_PATH!, "library", lib.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "brand.md"), "hi\n");
    const r = await call("delete_file", { path: "Agent tools/Library/brand.md" });
    assert.equal(r.isError, false, r.text);
    assert.equal(await prisma.libraryFile.findUnique({ where: { id: lib.id } }), null);
  });

  it("deletes a task's output folder by its Task outputs path", async () => {
    const task = await prisma.task.create({ data: { title: "Run", description: "d" } });
    const run = await folder("Run output", null, { taskId: task.id, taskOutput: true });
    const out = await file("out.txt", run.id, { taskId: task.id });
    const refused = await call("delete_file", { path: "Task outputs/Run output" });
    assert.equal(refused.isError, true);
    const r = await call("delete_file", { path: "Task outputs/Run output", recursive: true });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.deletedPaths, ["Task outputs/Run output", "Task outputs/Run output/out.txt"]);
    assert.equal(await exists(out.id), false);
  });
});

describe("MCP move_file", () => {
  it("renames a folder, keeping what's inside", async () => {
    const top = await folder("Florida 2027");
    const inner = await file("a.mp4", top.id);
    const r = await call("move_file", { path: "Florida 2027", name: "Florida-2027" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.from, "Florida 2027");
    assert.equal(r.data.path, "Florida-2027");
    assert.equal((await prisma.file.findUnique({ where: { id: inner.id } })).parentId, top.id);
  });

  it("moves into a folder path (made if missing) and back to the top level", async () => {
    const f = await folder("Manatees");
    const r = await call("move_file", { id: f.id, toFolderPath: "Trips/Florida" });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.data.path, "Trips/Florida/Manatees");
    const back = await call("move_file", { id: f.id, toFolderPath: "", name: "Manatees 2" });
    assert.equal(back.isError, false, back.text);
    assert.equal(back.data.path, "Manatees 2");
  });

  it("refuses name clashes, moving into itself, system folders and Task outputs", async () => {
    const a = await folder("Clash A");
    await folder("Clash B");
    const child = await folder("Child", a.id);
    assert.equal((await call("move_file", { id: a.id, name: "Clash B" })).isError, true);
    const into = await call("move_file", { id: a.id, toFolderId: child.id });
    assert.equal(into.isError, true);
    assert.match(into.text, /into itself/);
    assert.equal((await call("move_file", { id: a.id, toFolderPath: "Task outputs" })).isError, true);
    assert.equal((await call("move_file", { path: "Agent tools", name: "x" })).isError, true);
    assert.equal((await call("move_file", { id: a.id, name: "a/b" })).isError, true);
    assert.equal((await call("move_file", { id: a.id })).isError, true);
  });
});
