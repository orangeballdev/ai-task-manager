// Files → Agent tools reference files against a throwaway database and attachments folder:
// uploading a file and a folder through POST /api/files/upload?parentId=agent-tools, browsing
// the folder through GET /api/files, editing details through PATCH /api/files/[id], removing,
// agents saving files (.agent-tools-save.json), the list each workload's agent is given, and
// moving the old Library in (idempotently).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-agent-tools-");
process.env.ATTACHMENTS_PATH = path.join(tmp.dir, "attachments");
process.env.TOOLS_PATH = path.join(tmp.dir, "tools");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

/* eslint-disable @typescript-eslint/no-explicit-any */
let prisma: any;
let store: typeof import("../agent-tool-files-store");
let pure: typeof import("../agent-tool-files");
let filesRoute: typeof import("../../app/api/files/route");
let uploadRoute: typeof import("../../app/api/files/upload/route");
let fileRoute: typeof import("../../app/api/files/[id]/route");
let downloadRoute: typeof import("../../app/api/files/[id]/download/route");
let NextRequest: typeof import("next/server").NextRequest;

const BASE = "http://localhost:3000";

async function upload(name: string, text: string): Promise<string> {
  const { createUpload, appendUploadChunk } = await import("../local-uploads");
  const bytes = Buffer.from(text);
  const r = await createUpload(name, bytes.length);
  assert.ok(r.ok);
  const done = await appendUploadChunk(r.value.id, 0, bytes);
  assert.ok(done.ok && done.value.complete);
  return r.value.id;
}

async function json(res: Response): Promise<any> {
  return res.json();
}

function req(url: string, init?: { method?: string; body?: unknown }) {
  return new NextRequest(`${BASE}${url}`, {
    method: init?.method ?? "GET",
    ...(init?.body !== undefined && { body: JSON.stringify(init.body), headers: { "Content-Type": "application/json" } }),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

before(async () => {
  prisma = (await import("../db")).prisma;
  store = await import("../agent-tool-files-store");
  pure = await import("../agent-tool-files");
  filesRoute = await import("../../app/api/files/route");
  uploadRoute = await import("../../app/api/files/upload/route");
  fileRoute = await import("../../app/api/files/[id]/route");
  downloadRoute = await import("../../app/api/files/[id]/download/route");
  NextRequest = (await import("next/server")).NextRequest;
});

after(async () => {
  await prisma?.$disconnect?.();
  // Stored trees are read-only; unlock them so the temp dir can go.
  const unlock = (p: string) => {
    for (const d of fs.readdirSync(p, { withFileTypes: true })) {
      const q = path.join(p, d.name);
      if (d.isDirectory() && !d.isSymbolicLink()) { fs.chmodSync(q, 0o755); unlock(q); }
    }
  };
  try { unlock(tmp.dir); } catch { /* best effort */ }
  tmp.cleanup();
});

describe("Agent tools reference files", () => {
  let fileId = "";
  let folderId = "";

  it("uploads a single file with a description and workloads", async () => {
    const uploadId = await upload("ggml-small.en.bin", "MODEL");
    const res = await uploadRoute.POST(req("/api/files/upload?parentId=agent-tools", {
      method: "POST",
      body: { files: [{ uploadId, path: "ggml-small.en.bin" }], description: "Whisper small.en", workloads: ["video"] },
    }));
    assert.equal(res.status, 201);
    const [entry] = (await json(res)).files;
    fileId = entry.id;
    assert.match(fileId, /^agent-tools:file:/);
    assert.equal(entry.isFolder, false);
    assert.equal(entry.agentTool.kind, "file");
    assert.equal(entry.agentTool.editable, true);
    assert.deepEqual(entry.agentTool.meta, { description: "Whisper small.en", workloads: ["video"], savedByTask: false });
    assert.ok(fs.readFileSync(entry.agentTool.path, "utf8") === "MODEL");
    assert.ok(entry.agentTool.path.startsWith(path.join(process.env.ATTACHMENTS_PATH!, "agent-tools")));
    // Read-only, as a reminder to agents.
    assert.equal(fs.statSync(entry.agentTool.path).mode & 0o222, 0);
  });

  it("uploads a folder and keeps its structure", async () => {
    const a = await upload("reel_link_av.py", "print('link')\n");
    const b = await upload("README.md", "# kit\n");
    const res = await uploadRoute.POST(req("/api/files/upload?parentId=agent-tools", {
      method: "POST",
      body: {
        files: [{ uploadId: a, path: "bj-kit/scripts/reels/reel_link_av.py" }, { uploadId: b, path: "bj-kit/README.md" }],
        description: "Blaise & Joe editing kit",
        workloads: null,
      },
    }));
    assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
    const [entry] = (await json(res)).files;
    folderId = entry.id;
    assert.equal(entry.isFolder, true);
    assert.equal(entry.name, "bj-kit");
    assert.match(entry.agentTool.kindLabel, /2 files/);
    assert.equal(fs.readFileSync(path.join(entry.agentTool.path, "scripts", "reels", "reel_link_av.py"), "utf8"), "print('link')\n");
  });

  it("refuses a name that's already taken, and bad layouts", async () => {
    const dup = await upload("bj-kit", "x");
    const taken = await uploadRoute.POST(req("/api/files/upload?parentId=agent-tools", { method: "POST", body: { files: [{ uploadId: dup, path: "bj-kit" }] } }));
    assert.equal(taken.status, 409);
    const bad = await uploadRoute.POST(req("/api/files/upload?parentId=agent-tools", { method: "POST", body: { files: [{ uploadId: dup, path: "../x" }] } }));
    assert.equal(bad.status, 400);
    // Uploading into a folder inside Agent tools isn't a thing.
    const inside = await uploadRoute.POST(req(`/api/files/upload?parentId=${encodeURIComponent(folderId)}`, { method: "POST", body: { uploadIds: [dup] } }));
    assert.equal(inside.status, 400);
  });

  it("lists everything together in Agent tools and browses into the folder", async () => {
    const top = await json(await filesRoute.GET(req("/api/files?parentId=agent-tools")));
    const names = top.entries.map((e: { name: string }) => e.name);
    assert.ok(names.includes("ggml-small.en.bin") && names.includes("bj-kit"), names.join(", "));

    const inside = await json(await filesRoute.GET(req(`/api/files?parentId=${encodeURIComponent(folderId)}`)));
    assert.deepEqual(inside.entries.map((e: { name: string; isFolder: boolean }) => [e.name, e.isFolder]), [["scripts", true], ["README.md", false]]);
    assert.deepEqual(inside.breadcrumbs.map((b: { name: string }) => b.name), ["Agent tools", "bj-kit"]);

    const scripts = inside.entries[0];
    const reels = (await json(await filesRoute.GET(req(`/api/files?parentId=${encodeURIComponent(scripts.id)}`)))).entries[0];
    const deeper = await json(await filesRoute.GET(req(`/api/files?parentId=${encodeURIComponent(reels.id)}`)));
    assert.deepEqual(deeper.breadcrumbs.map((b: { name: string }) => b.name), ["Agent tools", "bj-kit", "scripts", "reels"]);
    const script = deeper.entries[0];
    assert.equal(script.name, "reel_link_av.py");
    assert.equal(script.agentTool.removable, false);
    assert.equal(script.agentTool.editable, false);

    const dl = await downloadRoute.GET(req(`/api/files/${encodeURIComponent(script.id)}/download`), params(script.id));
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), "print('link')\n");

    // A file inside the folder can't be edited or removed on its own.
    const patch = await fileRoute.PATCH(req(`/api/files/${encodeURIComponent(script.id)}`, { method: "PATCH", body: { description: "x" } }), params(script.id));
    assert.equal(patch.status, 400);
    const del = await fileRoute.DELETE(req(`/api/files/${encodeURIComponent(script.id)}`, { method: "DELETE" }), params(script.id));
    assert.equal(del.status, 400);
  });

  it("edits an item's name, description and workloads", async () => {
    const res = await fileRoute.PATCH(req(`/api/files/${encodeURIComponent(folderId)}`, {
      method: "PATCH",
      body: { name: "bj-kit-v2", description: "Kit, v2", workloads: ["video"] },
    }), params(folderId));
    assert.equal(res.status, 200);
    const entry = await json(res);
    assert.equal(entry.name, "bj-kit-v2");
    assert.deepEqual(entry.agentTool.meta.workloads, ["video"]);
    assert.ok(fs.existsSync(path.join(entry.agentTool.path, "scripts", "reels", "reel_link_av.py")));

    const bad = await fileRoute.PATCH(req(`/api/files/${encodeURIComponent(folderId)}`, { method: "PATCH", body: { workloads: ["nope"] } }), params(folderId));
    assert.equal(bad.status, 400);
    const move = await fileRoute.PATCH(req(`/api/files/${encodeURIComponent(folderId)}`, { method: "PATCH", body: { parentId: null } }), params(folderId));
    assert.equal(move.status, 400);
    // Plugin downloads and approved packages stay managed by the worker.
    const pkg = await fileRoute.PATCH(req("/api/files/agent-tools:package:pip-x", { method: "PATCH", body: { description: "x" } }), params("agent-tools:package:pip-x"));
    assert.equal(pkg.status, 400);
  });

  it("gives each workload's agent only what it's offered, by absolute path", async () => {
    const all = await store.listAgentToolFiles(prisma);
    const offered = (workload: string) => store.presentOnDisk(pure.agentToolFilesForWorkload(all, workload));
    assert.deepEqual(offered("video").map((f) => f.name).sort(), ["bj-kit-v2", "ggml-small.en.bin"]);
    assert.deepEqual(offered("coding").map((f) => f.name), []);
    const prompt = pure.buildAgentToolFilesPrompt(offered("video"), (f) => store.agentToolFilePath(f));
    assert.match(prompt, /^## Agent tools files/);
    assert.ok(prompt.includes(`${store.agentToolFilePath(offered("video").find((f) => f.name === "bj-kit-v2")!)}/\` (folder, 2 files`));
    assert.match(prompt, /Whisper small\.en/);
  });

  it("lets an agent save and update its own file, never the user's", async () => {
    const task = await prisma.task.create({ data: { title: "Clone Joe's voice", description: "x" } });
    const src = path.join(tmp.dir, "joe_voice.pt");
    fs.writeFileSync(src, "v1");
    const first = await store.saveAgentToolFileFromPath(prisma, src, { name: "joe_voice.pt", description: "Joe's voice", workloads: '["video"]' }, task.id);
    assert.ok(first.ok && !first.value.replaced);
    fs.writeFileSync(src, "v2!");
    const second = await store.saveAgentToolFileFromPath(prisma, src, { name: "joe_voice.pt", description: "Joe's voice, better", workloads: null }, task.id);
    assert.ok(second.ok && second.value.replaced);
    assert.equal(fs.readFileSync(store.agentToolFilePath(second.value.file), "utf8"), "v2!");
    assert.equal(second.value.file.sourceTaskId, task.id);

    const entry = (await json(await filesRoute.GET(req("/api/files?parentId=agent-tools")))).entries.find((e: { name: string }) => e.name === "joe_voice.pt");
    assert.equal(entry.task.id, task.id);
    assert.equal(entry.agentTool.meta.savedByTask, true);

    // The user's own upload (and any folder) is never overwritten.
    const user = await store.saveAgentToolFileFromPath(prisma, src, { name: "ggml-small.en.bin", description: "x", workloads: null }, task.id);
    assert.ok(!user.ok && user.status === 409);
    const folder = await store.saveAgentToolFileFromPath(prisma, src, { name: "bj-kit-v2", description: "x", workloads: null }, task.id);
    assert.ok(!folder.ok && folder.status === 409);
  });

  it("removes a folder item with everything in it", async () => {
    const entry = await json(await fileRoute.GET(req(`/api/files/${encodeURIComponent(folderId)}`), params(folderId)));
    const res = await fileRoute.DELETE(req(`/api/files/${encodeURIComponent(folderId)}`, { method: "DELETE" }), params(folderId));
    assert.equal(res.status, 204);
    assert.equal(fs.existsSync(entry.agentTool.path), false);
    assert.equal(await prisma.agentToolFile.findUnique({ where: { id: folderId.split(":").pop() } }), null);
  });
});

describe("moving the old Library into Agent tools", () => {
  it("moves rows and files, keeps their details, links the old folder and can run again", async () => {
    const task = await prisma.task.create({ data: { title: "Saver", description: "x" } });
    const accessed = new Date("2026-02-02T00:00:00Z");
    const a = await prisma.libraryFile.create({ data: { name: "lut.cube", description: "Film LUT", workloads: '["video"]', size: 3, lastAccessedAt: accessed, lastAccessedBy: "agent" } });
    const b = await prisma.libraryFile.create({ data: { name: "style.md", description: "House style", size: 2, sourceTaskId: task.id } });
    // Clashes with something already in Agent tools.
    const c = await prisma.libraryFile.create({ data: { name: "ggml-small.en.bin", description: "Old copy", size: 1 } });
    const libDir = store.getLegacyLibraryDir();
    for (const [row, body] of [[a, "LUT"], [b, "st"], [c, "o"]] as const) {
      fs.mkdirSync(path.join(libDir, row.id), { recursive: true });
      fs.writeFileSync(path.join(libDir, row.id, row.name), body);
    }

    const r = await store.migrateLibraryToAgentTools(prisma);
    assert.deepEqual(r, { rows: 3, folders: 3, linked: true });
    assert.equal(await prisma.libraryFile.count(), 0);

    const lut = await prisma.agentToolFile.findUnique({ where: { id: a.id } });
    assert.equal(lut.description, "Film LUT");
    assert.equal(lut.workloads, '["video"]');
    assert.equal(lut.lastAccessedBy, "agent");
    assert.equal(lut.createdAt.getTime(), a.createdAt.getTime());
    assert.equal(fs.readFileSync(store.agentToolFilePath(lut), "utf8"), "LUT");
    const style = await prisma.agentToolFile.findUnique({ where: { id: b.id } });
    assert.equal(style.sourceTaskId, task.id);
    const clash = await prisma.agentToolFile.findUnique({ where: { id: c.id } });
    assert.equal(clash.name, "ggml-small.en (library).bin");
    assert.equal(fs.readFileSync(store.agentToolFilePath(clash), "utf8"), "o");

    // Old absolute paths (and CTM_LIBRARY_DIR) still resolve through the symlink.
    assert.ok(fs.lstatSync(libDir).isSymbolicLink());
    assert.equal(fs.readFileSync(path.join(libDir, a.id, "lut.cube"), "utf8"), "LUT");

    // Idempotent: nothing left to move, nothing changes.
    assert.deepEqual(await store.migrateLibraryToAgentTools(prisma), { rows: 0, folders: 0, linked: false });
    assert.equal(fs.readFileSync(store.agentToolFilePath(lut), "utf8"), "LUT");
    // And an old link to a Library file opens the moved file.
    const old = await json(await fileRoute.GET(req(`/api/files/agent-tools:library:${a.id}`), params(`agent-tools:library:${a.id}`)));
    assert.equal(old.name, "lut.cube");
  });

  it("finishes a half-done move (rows already moved, files still in the old folder)", async () => {
    const other = path.join(tmp.dir, "other-host");
    const libDir = path.join(other, "library");
    const toolsDir = path.join(other, "agent-tools");
    fs.mkdirSync(path.join(libDir, "X1"), { recursive: true });
    fs.writeFileSync(path.join(libDir, "X1", "f.bin"), "x");
    // Already there (moved before a crash): left alone, and the old folder isn't linked over it.
    fs.mkdirSync(path.join(toolsDir, "X2"), { recursive: true });
    fs.mkdirSync(path.join(libDir, "X2"), { recursive: true });
    const r = await store.migrateLibraryToAgentTools(prisma, { library: libDir, agentTools: toolsDir });
    assert.deepEqual(r, { rows: 0, folders: 1, linked: false });
    assert.equal(fs.readFileSync(path.join(toolsDir, "X1", "f.bin"), "utf8"), "x");
    assert.ok(fs.existsSync(path.join(libDir, "X2")));
  });
});
