// MCP Files tools (list_files, search_files, get_file_info, read_file, list_agent_tools,
// get_plugin_status) through the real JSON-RPC dispatcher and a throwaway database, plus
// get_download_url on what they return — including an Agent tools reference file served by the signed
// link. The reference files start as old Library rows, so this also covers the migration end to end.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-mcp-files-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.TOOLS_PATH = path.join(tmp.dir, "tools");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let config: McpServerConfig<any>;
let nextId = 1;
const ORIGIN = "https://tasks.example.com";

async function call(name: string, args: Record<string, unknown>, access: "read" | "write" = "read") {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access, ctx: { tokenId: "t", tokenName: "test", origin: ORIGIN } },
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

const ids: Record<string, string> = {};

before(async () => {
  const { MCP_TOOLS, MCP_PROMPTS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS, prompts: MCP_PROMPTS, instructions: "test" };
  prisma = (await import("../db")).prisma;

  const task = await prisma.task.create({ data: { title: "Quarterly report", description: "Write it" } });
  ids.task = task.id;
  const run = await prisma.file.create({ data: { name: "Quarterly report", isFolder: true, taskId: task.id, taskOutput: true } });
  ids.run = run.id;
  const report = await prisma.file.create({ data: { name: "report.md", parentId: run.id, taskId: task.id, content: "# Q3\nRevenue up.", size: 16, mimeType: "text/markdown" } });
  ids.report = report.id;
  const clients = await prisma.file.create({ data: { name: "Clients", isFolder: true } });
  const acme = await prisma.file.create({ data: { name: "Acme", isFolder: true, parentId: clients.id } });
  ids.acme = acme.id;
  const notes = await prisma.file.create({ data: { name: "notes.md", parentId: acme.id, content: "Call Wile E. on Monday", size: 22, protected: true } });
  ids.notes = notes.id;
  const blob = await prisma.file.create({ data: { name: "logo.png", parentId: clients.id, blob: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]), size: 8, mimeType: "image/png" } });
  ids.blob = blob.id;
  // An output folder whose task was deleted.
  await prisma.file.create({ data: { name: "Old run", isFolder: true, taskId: null, taskOutput: true } });

  // The old Library: one user upload, one saved by an agent's task, scoped to video. Moved into
  // Agent tools by the startup migration below.
  const lib = await prisma.libraryFile.create({ data: { name: "brand-guide.md", description: "Colours and fonts for every design", size: 20 } });
  ids.lib = lib.id;
  const libDir = path.join(process.env.ATTACHMENTS_PATH!, "library", lib.id);
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(libDir, "brand-guide.md"), "Primary: #ff6600\nFont: Inter\n");
  const voice = await prisma.libraryFile.create({ data: { name: "joe_voice.pt", description: "Cloned voice", size: 4, workloads: JSON.stringify(["video"]), sourceTaskId: task.id } });
  ids.voice = voice.id;
  const voiceDir = path.join(process.env.ATTACHMENTS_PATH!, "library", voice.id);
  fs.mkdirSync(voiceDir, { recursive: true });
  fs.writeFileSync(path.join(voiceDir, "joe_voice.pt"), Buffer.from([1, 0, 2, 0]));
  const { migrateLibraryToAgentTools } = await import("../agent-tool-files-store");
  await migrateLibraryToAgentTools(prisma);

  // An uploaded folder in Agent tools, kept with its structure.
  const kit = await prisma.agentToolFile.create({ data: { name: "bj-kit", isFolder: true, description: "Reel scripts", size: 12, fileCount: 1, workloads: JSON.stringify(["video"]) } });
  ids.kit = kit.id;
  const kitDir = path.join(process.env.ATTACHMENTS_PATH!, "agent-tools", kit.id, "bj-kit", "scripts", "reels");
  fs.mkdirSync(kitDir, { recursive: true });
  fs.writeFileSync(path.join(kitDir, "reel_link_av.py"), "print('hi')\n");

  // An approved pip package that failed on the live worker, and a downloaded file.
  const requestedAt = "2026-01-01T00:00:00.000Z";
  await prisma.setting.create({
    data: {
      key: "agent_packages",
      value: JSON.stringify({
        "pip-demucs": { kind: "pip", spec: "demucs==4.0.1", name: "demucs", reason: "Split vocals", taskId: task.id, requestedAt },
      }),
    },
  });
  await prisma.workerHeartbeat.create({
    data: {
      id: "w1",
      hostname: "worker-1",
      capabilities: "[]",
      components: JSON.stringify({ "pkg:pip-demucs": { state: "failed", error: "No matching distribution", requestedAt } }),
      lastSeenAt: new Date(),
    },
  });
  await prisma.setting.create({ data: { key: "workload_plugins", value: JSON.stringify({ video: true }) } });
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("MCP Files tools", () => {
  it("are registered as read tools, visible to read-only tokens", async () => {
    const res = await handleMcpMessage({ jsonrpc: "2.0", id: 0, method: "tools/list" }, config, { access: "read", ctx: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const names = (res as any).result.tools.map((t: { name: string }) => t.name);
    for (const n of ["list_files", "search_files", "get_file_info", "read_file", "list_agent_tools", "get_plugin_status"]) {
      assert.ok(names.includes(n), n);
    }
    assert.equal(new Set(names).size, names.length, "no duplicate tool names");
  });

  it("lists the top level: the two virtual folders, then the user's own folders", async () => {
    const r = await call("list_files", {});
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.entries.map((e: { name: string }) => e.name), ["Agent tools", "Task outputs", "Clients"]);
    assert.equal(r.data.path, "");
  });

  it("lists Task outputs with the task each run came from", async () => {
    const r = await call("list_files", { path: "Task outputs" });
    const run = r.data.entries.find((e: { name: string }) => e.name === "Quarterly report");
    assert.equal(run.taskId, ids.task);
    assert.equal(run.taskTitle, "Quarterly report");
    assert.equal(run.path, "Task outputs/Quarterly report");
    assert.equal(r.data.entries.find((e: { name: string }) => e.name === "Old run").taskDeleted, true);
    const inside = await call("list_files", { path: "Task outputs/Quarterly report" });
    assert.deepEqual(inside.data.entries.map((e: { path: string }) => e.path), ["Task outputs/Quarterly report/report.md"]);
  });

  it("walks a folder recursively, with paging", async () => {
    const r = await call("list_files", { path: "Clients", recursive: true });
    assert.deepEqual(r.data.entries.map((e: { path: string }) => e.path), ["Clients/Acme", "Clients/logo.png", "Clients/Acme/notes.md"]);
    const page = await call("list_files", { path: "Clients", recursive: true, limit: 2 });
    assert.equal(page.data.count, 2);
    assert.equal(page.data.nextOffset, 2);
    const rest = await call("list_files", { path: "Clients", recursive: true, limit: 2, offset: 2 });
    assert.deepEqual(rest.data.entries.map((e: { name: string }) => e.name), ["notes.md"]);
  });

  it("lists reference files and folders directly in Agent tools, next to the packages", async () => {
    const tools = await call("list_files", { path: "Agent tools" });
    const names = tools.data.entries.map((e: { name: string }) => e.name);
    assert.ok(names.includes("demucs==4.0.1"), names.join(", "));
    assert.ok(names.includes("brand-guide.md") && names.includes("joe_voice.pt") && names.includes("bj-kit"), names.join(", "));
    assert.ok(!names.includes("Library"), "no Library folder any more");
    const voice = tools.data.entries.find((e: { name: string }) => e.name === "joe_voice.pt");
    assert.equal(voice.taskId, ids.task);
    assert.equal(voice.path, "Agent tools/joe_voice.pt");
    assert.equal(tools.data.entries.find((e: { name: string }) => e.name === "bj-kit").type, "folder");

    // The old Library folder id and paths still lead to the same place.
    const legacy = await call("list_files", { id: "agent-tools-library" });
    assert.equal(legacy.isError, false, legacy.text);
    assert.equal(legacy.data.path, "Agent tools");
    const legacyPath = await call("get_file_info", { path: "Agent tools/Library/brand-guide.md" });
    assert.equal(legacyPath.data.path, "Agent tools/brand-guide.md");
  });

  it("browses into an uploaded folder, recursively too", async () => {
    const r = await call("list_files", { path: "Agent tools/bj-kit", recursive: true });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.entries.map((e: { path: string }) => e.path), [
      "Agent tools/bj-kit/scripts",
      "Agent tools/bj-kit/scripts/reels",
      "Agent tools/bj-kit/scripts/reels/reel_link_av.py",
    ]);
    const script = await call("read_file", { path: "Agent tools/bj-kit/scripts/reels/reel_link_av.py" });
    assert.equal(script.isError, false, script.text);
    assert.equal(script.data.content, "print('hi')\n");
    const info = await call("get_file_info", { path: "Agent tools/bj-kit" });
    assert.equal(info.data.type, "folder");
    assert.equal(info.data.description, "Reel scripts");
    assert.deepEqual(info.data.workloads, ["video"]);
    assert.ok(String(info.data.agentPath).endsWith(path.join(ids.kit, "bj-kit")));
  });

  it("gives a reference file's description, workloads and who saved it (kept by the migration)", async () => {
    const user = await call("get_file_info", { path: "Agent tools/brand-guide.md" });
    assert.equal(user.isError, false, user.text);
    assert.equal(user.data.description, "Colours and fonts for every design");
    assert.equal(user.data.workloads, "all");
    assert.deepEqual(user.data.savedBy, { type: "user" });
    assert.equal(user.data.fileId, `agent-tools:file:${ids.lib}`);

    // An old Library id still opens it.
    const agent = await call("get_file_info", { id: `agent-tools:library:${ids.voice}` });
    assert.deepEqual(agent.data.workloads, ["video"]);
    assert.deepEqual(agent.data.savedBy, { type: "agent", taskId: ids.task, taskTitle: "Quarterly report" });
  });

  it("gives a File row's details, with its task and reference path, by id or path", async () => {
    const byPath = await call("get_file_info", { path: "Task outputs/Quarterly report/report.md" });
    assert.equal(byPath.data.id, ids.report);
    assert.equal(byPath.data.fileId, ids.report);
    assert.deepEqual(byPath.data.task, { id: ids.task, title: "Quarterly report" });
    assert.equal(byPath.data.referencePath, "files/Quarterly report/report.md");
    const byRelative = await call("get_file_info", { path: "files/Quarterly report/report.md" });
    assert.equal(byRelative.data.id, ids.report);
    const folder = await call("get_file_info", { id: ids.acme });
    assert.equal(folder.data.type, "folder");
    assert.equal(folder.data.childCount, 1);
    assert.equal(folder.data.path, "Clients/Acme");
    // Never exposes where the bytes are kept on the server.
    assert.equal(JSON.stringify(byPath.data).includes("diskPath"), false);
    const missing = await call("get_file_info", { path: "Clients/Nope" });
    assert.equal(missing.isError, true);
  });

  it("searches by name (and content) across folders, then Agent tools", async () => {
    const r = await call("search_files", { query: "NOTES" });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.entries.map((e: { path: string; matchedIn: string }) => [e.path, e.matchedIn]), [["Clients/Acme/notes.md", "name"]]);
    const content = await call("search_files", { query: "Revenue" });
    assert.deepEqual(content.data.entries.map((e: { id: string; matchedIn: string }) => [e.id, e.matchedIn]), [[ids.report, "content"]]);
    const lib = await call("search_files", { query: "voice" });
    assert.ok(lib.data.entries.some((e: { path: string }) => e.path === "Agent tools/joe_voice.pt"));
  });

  it("reads text files and refuses binary ones", async () => {
    const notes = await call("read_file", { path: "Clients/Acme/notes.md" });
    assert.equal(notes.isError, false, notes.text);
    assert.equal(notes.data.content, "Call Wile E. on Monday");
    const lib = await call("read_file", { id: `agent-tools:file:${ids.lib}` });
    assert.equal(lib.data.content, "Primary: #ff6600\nFont: Inter\n");
    const truncated = await call("read_file", { id: ids.report, maxChars: 100 });
    assert.equal(truncated.data.content, "# Q3\nRevenue up.");

    const png = await call("read_file", { id: ids.blob });
    assert.equal(png.isError, true);
    assert.match(png.text, /binary.*get_download_url/);
    const model = await call("read_file", { path: "Agent tools/joe_voice.pt" });
    assert.equal(model.isError, true);
    const folder = await call("read_file", { path: "Clients" });
    assert.match(folder.text, /folder/);
  });

  it("gets a download link for a listed File row and a reference file, and the link serves the reference file", async () => {
    const row = await call("get_download_url", { fileId: ids.notes });
    assert.equal(row.isError, false, row.text);
    assert.ok(row.data.url.startsWith(`${ORIGIN}/api/v1/downloads/`));

    const lib = await call("get_download_url", { fileId: `agent-tools:file:${ids.lib}` });
    assert.equal(lib.isError, false, lib.text);
    assert.equal(lib.data.name, "brand-guide.md");
    const token = lib.data.url.split("/").pop();
    const { GET } = await import("../../app/api/v1/downloads/[token]/route");
    const { NextRequest } = await import("next/server");
    const res = await GET(new NextRequest(lib.data.url), { params: Promise.resolve({ token }) });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "Primary: #ff6600\nFont: Inter\n");

    const folder = await call("get_download_url", { fileId: `agent-tools:file:${ids.kit}` });
    assert.equal(folder.isError, true);
    const pkg = await call("get_download_url", { fileId: "agent-tools:package:pip-demucs" });
    assert.equal(pkg.isError, true);
  });

  it("lists agent tools with status and the failure reason", async () => {
    const r = await call("list_agent_tools", {});
    assert.equal(r.isError, false, r.text);
    const demucs = r.data.tools.find((t: { name: string }) => t.name === "demucs==4.0.1");
    assert.equal(demucs.kind, "pip_package");
    assert.equal(demucs.version, "4.0.1");
    assert.equal(demucs.status, "failed");
    assert.equal(demucs.reason, "No matching distribution");
    assert.equal(demucs.purpose, "Split vocals");
    assert.equal(r.data.referenceFiles.count, 3);
    assert.ok(!r.data.tools.some((t: { name: string }) => t.name === "bj-kit"), "reference items aren't tools");
    const downloads = await call("list_agent_tools", { kind: "downloads" });
    assert.ok(downloads.data.tools.every((t: { kind: string }) => t.kind === "plugin_download"));
  });

  it("says whether the Video plugin is ready and which tools it's missing", async () => {
    const r = await call("get_plugin_status", { plugin: "video" });
    assert.equal(r.isError, false, r.text);
    const v = r.data.plugins[0];
    assert.equal(v.id, "video");
    assert.equal(v.enabled, true);
    assert.equal(v.ready, false);
    assert.equal(v.readiness, "missing");
    assert.ok(v.missingTools.includes("FFmpeg"));
    assert.equal(r.data.workers[0].hostname, "worker-1");
    assert.equal(r.data.workers[0].live, true);
    const all = await call("get_plugin_status", {});
    assert.deepEqual(all.data.plugins.map((p: { id: string }) => p.id), ["coding", "general", "design", "video"]);
  });
});
