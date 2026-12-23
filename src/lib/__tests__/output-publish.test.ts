/**
 * Output files are published on every terminal path, not only on success: a cancelled or failed
 * run saves what it wrote to output/ as a pending version, the next run replaces that version in
 * place (no duplicates), the storage mode is honoured, and a publish failure never throws.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { hasOutputFiles, needsOutputBackfill, publishTaskOutputs, type PublishDeps } from "../output-publish";
import { subtreeRows } from "../output-versions";
import { saveOutputDirToFiles } from "../task-files-runtime";

interface Row {
  id: string;
  taskId: string | null;
  parentId: string | null;
  name: string;
  isFolder: boolean;
  content?: string | null;
  diskPath?: string | null;
  protected: boolean;
  taskOutput: boolean;
  outputPending: boolean;
  outputVersion: number | null;
  size: number | null;
  createdAt: Date;
}

/** Just enough of Prisma's File model for saveOutputDirToFiles(), with cascading deletes. */
function fakePrisma() {
  const rows: Row[] = [];
  let n = 0;
  const pick = (r: Row, select?: Record<string, boolean>) =>
    select ? Object.fromEntries(Object.keys(select).map((k) => [k, (r as unknown as Record<string, unknown>)[k]])) : r;
  const matches = (r: Row, where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => (r as unknown as Record<string, unknown>)[k] === v);
  return {
    rows,
    file: {
      findMany: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) =>
        rows.filter((r) => matches(r, where)).map((r) => pick(r, select)),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => rows.find((r) => matches(r, where)) ?? null,
      create: async ({ data }: { data: Partial<Row> }) => {
        const row: Row = {
          id: `f${++n}`, taskId: null, parentId: null, name: "", isFolder: false, protected: false, taskOutput: false, outputPending: false, outputVersion: null, size: null,
          createdAt: new Date(Date.now() + n), ...data,
        } as Row;
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => Object.assign(rows.find((r) => r.id === where.id)!, data),
      deleteMany: async ({ where }: { where: { id: string } }) => {
        const doomed = new Set(subtreeRows(rows, where.id).map((r) => r.id));
        for (let i = rows.length - 1; i >= 0; i--) if (doomed.has(rows[i].id)) rows.splice(i, 1);
        return { count: doomed.size };
      },
    },
  };
}

const noLog = async () => {};
const topFolders = (prisma: ReturnType<typeof fakePrisma>) => prisma.rows.filter((r) => r.isFolder && r.parentId === null);
const versionFolders = (prisma: ReturnType<typeof fakePrisma>) =>
  prisma.rows.filter((r) => r.outputVersion !== null).sort((a, b) => a.outputVersion! - b.outputVersion!);
const filesIn = (prisma: ReturnType<typeof fakePrisma>, folderId: string) =>
  subtreeRows(prisma.rows, folderId).filter((r) => !r.isFolder).map((r) => r.name).sort();

let tmp: string;
let workspace: string;
let savedTaskFilesPath: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "output-publish-"));
  workspace = path.join(tmp, "ws");
  fs.mkdirSync(path.join(workspace, "output"), { recursive: true });
  savedTaskFilesPath = process.env.TASK_FILES_PATH;
  process.env.TASK_FILES_PATH = path.join(tmp, "task-files");
});

afterEach(() => {
  if (savedTaskFilesPath === undefined) delete process.env.TASK_FILES_PATH;
  else process.env.TASK_FILES_PATH = savedTaskFilesPath;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(rel: string, content: string | Buffer) {
  const p = path.join(workspace, "output", rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

const realDeps: PublishDeps = {
  upload: async () => { throw new Error("no remote in this test"); },
  save: saveOutputDirToFiles,
};

describe("saveOutputDirToFiles with partial runs", () => {
  it("a cancelled run's files are saved as a pending version that the next run replaces in place", async () => {
    const prisma = fakePrisma();
    write("guide.html", "<h1>draft</h1>");
    write("assets/hero.png", Buffer.alloc(10, 1));
    const first = await saveOutputDirToFiles({ prisma, taskId: "t1", title: "Guide", outputDir: path.join(workspace, "output"), mode: "local", log: noLog, partial: true });
    assert.equal(first.saved, 3, "two files and the version's manifest.json");
    assert.equal(topFolders(prisma).length, 1);
    assert.equal(versionFolders(prisma)[0].outputPending, true);
    const oldPng = prisma.rows.find((r) => r.name === "hero.png")!.diskPath!;
    assert.ok(fs.existsSync(path.join(tmp, "task-files", oldPng)));

    // The retried run finishes: one folder, same name, final, new contents.
    fs.rmSync(path.join(workspace, "output", "assets"), { recursive: true });
    write("guide.html", "<h1>final</h1>");
    const second = await saveOutputDirToFiles({ prisma, taskId: "t1", title: "Guide", outputDir: path.join(workspace, "output"), mode: "local", log: noLog });
    assert.equal(second.replaced, true);
    const folders = versionFolders(prisma);
    assert.deepEqual(topFolders(prisma).map((f) => f.name), ["Guide"]);
    assert.deepEqual(folders.map((f) => f.name), ["v1"], "no duplicate version");
    assert.equal(folders[0].outputPending, false);
    assert.deepEqual(filesIn(prisma, folders[0].id), ["guide.html", "manifest.json"]);
    assert.equal(prisma.rows.find((r) => r.name === "guide.html")!.content, "<h1>final</h1>");
    assert.ok(!fs.existsSync(path.join(tmp, "task-files", oldPng)), "the replaced copy's bytes are removed");

    // A later successful re-run still gets its own version.
    await saveOutputDirToFiles({ prisma, taskId: "t1", title: "Guide", outputDir: path.join(workspace, "output"), mode: "local", log: noLog });
    assert.deepEqual(topFolders(prisma).map((f) => f.name), ["Guide"]);
    assert.deepEqual(versionFolders(prisma).map((f) => f.name), ["v1", "v2"]);
  });

  it("keeps the version number when replacing, and leaves a protected pending folder alone", async () => {
    const prisma = fakePrisma();
    write("a.txt", "1");
    await saveOutputDirToFiles({ prisma, taskId: "t1", title: "T", outputDir: path.join(workspace, "output"), mode: "local", log: noLog });
    await saveOutputDirToFiles({ prisma, taskId: "t1", title: "T", outputDir: path.join(workspace, "output"), mode: "local", log: noLog, partial: true });
    await saveOutputDirToFiles({ prisma, taskId: "t1", title: "T", outputDir: path.join(workspace, "output"), mode: "local", log: noLog, partial: true });
    assert.deepEqual(versionFolders(prisma).map((f) => `${f.name}${f.outputPending ? " [pending]" : ""}`), ["v1", "v2 [pending]"]);

    versionFolders(prisma).find((f) => f.outputPending)!.protected = true;
    await saveOutputDirToFiles({ prisma, taskId: "t1", title: "T", outputDir: path.join(workspace, "output"), mode: "local", log: noLog });
    assert.deepEqual(versionFolders(prisma).map((f) => f.name), ["v1", "v2", "v3"]);
  });

  it("an unfinished run with nothing in output/ creates nothing and logs nothing", async () => {
    const prisma = fakePrisma();
    const logs: string[] = [];
    const res = await saveOutputDirToFiles({ prisma, taskId: "t1", title: "T", outputDir: path.join(workspace, "output"), mode: "local", log: async (m) => { logs.push(m); }, partial: true });
    assert.equal(res.saved, 0);
    assert.equal(prisma.rows.length, 0);
    assert.deepEqual(logs, []);
  });
});

describe("versions of a revised task's output", () => {
  const save = (prisma: ReturnType<typeof fakePrisma>) =>
    saveOutputDirToFiles({ prisma, taskId: "t1", title: "Manatee reels", outputDir: path.join(workspace, "output"), mode: "local", log: noLog });
  const inVersion = (prisma: ReturnType<typeof fakePrisma>, v: number, name: string) =>
    subtreeRows(prisma.rows, versionFolders(prisma).find((f) => f.outputVersion === v)!.id).find((r) => r.name === name)!;

  it("saves v1/, v2/, v3/ in one task folder, each complete and with plain file names", async () => {
    const prisma = fakePrisma();
    write("reel.mp4", Buffer.alloc(64, 1));
    write("cover/thumb.png", Buffer.alloc(32, 9));
    write("notes.md", "one");
    await save(prisma);
    write("reel.mp4", Buffer.alloc(64, 2)); // same size, new contents
    await save(prisma);
    write("notes.md", "three");
    const last = await save(prisma);

    assert.deepEqual(topFolders(prisma).map((f) => f.name), ["Manatee reels"]);
    assert.deepEqual(versionFolders(prisma).map((f) => f.name), ["v1", "v2", "v3"]);
    assert.equal(last.version, 3);
    for (const f of versionFolders(prisma)) assert.deepEqual(filesIn(prisma, f.id), ["manifest.json", "notes.md", "reel.mp4", "thumb.png"]);
    assert.ok(prisma.rows.every((r) => !/_v\d+/.test(r.name)));

    // Unchanged files are carried over without storing them again; changed ones never touch the old bytes.
    const [r1, r2, r3] = [1, 2, 3].map((v) => inVersion(prisma, v, "reel.mp4").diskPath!);
    assert.notEqual(r1, r2);
    assert.equal(r2, r3);
    assert.equal(fs.readFileSync(path.join(tmp, "task-files", r1))[0], 1);
    assert.equal(fs.readFileSync(path.join(tmp, "task-files", r3))[0], 2);
    assert.equal(new Set([1, 2, 3].map((v) => inVersion(prisma, v, "thumb.png").diskPath)).size, 1);
    assert.equal(inVersion(prisma, 1, "notes.md").content, "one");
    assert.equal(inVersion(prisma, 3, "notes.md").content, "three");
  });

  it("gives each version its own manifest.json", async () => {
    const prisma = fakePrisma();
    write("reel.mp4", Buffer.alloc(8, 1));
    write("manifest.json", JSON.stringify({ deliverables: [{ file: "reel.mp4", type: "edit", title: "Reel" }] }));
    await save(prisma);
    write("reel.srt", "1");
    await save(prisma);
    const manifest = (v: number) => JSON.parse(inVersion(prisma, v, "manifest.json").content!);
    assert.deepEqual(manifest(1), { version: 1, deliverables: [{ file: "reel.mp4", type: "edit", title: "Reel" }] });
    assert.equal(manifest(2).version, 2);
    assert.deepEqual(manifest(2).deliverables.map((d: { file: string }) => d.file), ["reel.mp4", "reel.srt"]);
  });

  it("replacing an unfinished version keeps bytes an unchanged file still uses", async () => {
    const prisma = fakePrisma();
    write("reel.mp4", Buffer.alloc(64, 1));
    await saveOutputDirToFiles({ prisma, taskId: "t1", title: "Manatee reels", outputDir: path.join(workspace, "output"), mode: "local", log: noLog, partial: true });
    const res = await save(prisma);
    assert.equal(res.replaced, true);
    assert.deepEqual(versionFolders(prisma).map((f) => f.name), ["v1"]);
    assert.ok(fs.existsSync(path.join(tmp, "task-files", inVersion(prisma, 1, "reel.mp4").diskPath!)));
  });
});

describe("publishTaskOutputs", () => {
  it("publishes a cancelled run's output (partial) to Files", async () => {
    const prisma = fakePrisma();
    write("guide.html", "<p>done</p>");
    const res = await publishTaskOutputs(
      { prisma, taskId: "t1", title: "Guide", workspacePath: workspace, output: { mode: "local" }, log: noLog, partial: true },
      realDeps,
    );
    assert.deepEqual(res, { ok: true, saved: 2, uploaded: 0, folderName: "Guide/v1" });
    assert.equal(versionFolders(prisma)[0].outputPending, true);
  });

  it("on a failed run with a remote destination, a failed upload is reported but local sidecars are still saved", async () => {
    const calls: string[] = [];
    const deps: PublishDeps = {
      upload: async (o) => { calls.push(`upload partial=${o.partial}`); return { ok: false, error: "bucket unreachable" }; },
      save: async (o) => { calls.push(`save ${o.mode} partial=${o.partial}`); return { saved: 1, errors: 0 }; },
    };
    write("video.mp4", "x");
    const logs: string[] = [];
    const res = await publishTaskOutputs(
      { prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "remote", connectionId: "c" }, log: async (m) => { logs.push(m); }, partial: true },
      deps,
    );
    assert.deepEqual(calls, ["upload partial=true", "save remote partial=true"]);
    assert.equal(res.ok, false);
    assert.equal(res.saved, 1);
    assert.match(res.error ?? "", /bucket unreachable/);
    assert.ok(logs.some((l) => /Uploading outputs to remote storage failed: bucket unreachable/.test(l)));
  });

  it("a completed run whose upload fails is not ok and saves nothing locally (unchanged behaviour)", async () => {
    let saved = false;
    write("a.txt", "x");
    const res = await publishTaskOutputs(
      { prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "both", connectionId: "c" }, log: noLog },
      { upload: async () => ({ ok: false, error: "nope" }), save: async () => { saved = true; return { saved: 1, errors: 0 }; } },
    );
    assert.equal(res.ok, false);
    assert.equal(saved, false);
  });

  it("uploads and saves when both succeed, and skips the upload for local-only outputs", async () => {
    write("a.txt", "x");
    const calls: string[] = [];
    const deps: PublishDeps = {
      upload: async () => { calls.push("upload"); return { ok: true, manifest: { files: [{}, {}] } }; },
      save: async () => { calls.push("save"); return { saved: 2, errors: 0 }; },
    };
    const both = await publishTaskOutputs({ prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "both", connectionId: "c" }, log: noLog }, deps);
    assert.deepEqual(both, { ok: true, saved: 2, uploaded: 2 });
    calls.length = 0;
    await publishTaskOutputs({ prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "local" }, log: noLog, partial: true }, deps);
    assert.deepEqual(calls, ["save"]);
  });

  it("never throws: a crashing save or logger is reported, not raised", async () => {
    write("a.txt", "x");
    const res = await publishTaskOutputs(
      { prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "local" }, log: async () => { throw new Error("db down"); }, partial: true },
      { upload: realDeps.upload, save: async () => { throw new Error("disk full"); } },
    );
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /disk full/);
  });

  it("stays quiet for an unfinished run that wrote nothing (hidden files don't count)", async () => {
    write(".scratch", "x");
    assert.equal(hasOutputFiles(path.join(workspace, "output")), false);
    let called = false;
    const res = await publishTaskOutputs(
      { prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "local" }, log: noLog, partial: true },
      { upload: realDeps.upload, save: async () => { called = true; return { saved: 0, errors: 0 }; } },
    );
    assert.deepEqual(res, { ok: true, saved: 0, uploaded: 0 });
    assert.equal(called, false);
  });

  it("a completed `result` task with files in output/ publishes them to Files (cmxtpefn9000201mvo8hqc9cm)", async () => {
    const prisma = fakePrisma();
    write("Calgary-Rockies-Rental-Guide.html", "<h1>guide</h1>");
    write("Calgary-Rockies-Rental-Guide.pdf", Buffer.alloc(3 * 1024 * 1024, 7));
    const logs: string[] = [];
    const res = await publishTaskOutputs(
      { prisma, taskId: "t1", title: "House hunt", workspacePath: workspace, output: { mode: "local" }, log: async (m) => { logs.push(m); }, incidental: true },
      realDeps,
    );
    assert.deepEqual(res, { ok: true, saved: 3, uploaded: 0, folderName: "House hunt/v1" });
    const folders = topFolders(prisma);
    assert.equal(folders.length, 1);
    assert.equal(folders[0].outputPending, false);
    assert.equal(folders[0].taskOutput, true);
    assert.deepEqual(filesIn(prisma, folders[0].id), ["Calgary-Rockies-Rental-Guide.html", "Calgary-Rockies-Rental-Guide.pdf", "manifest.json"]);
    assert.ok(logs.includes('Published output files: 3 to Files → Task outputs → "House hunt/v1".'), logs.join("\n"));
  });

  it("an incidental publish with an empty or missing output/ does nothing and logs nothing", async () => {
    const logs: string[] = [];
    let called = false;
    const deps: PublishDeps = { upload: realDeps.upload, save: async () => { called = true; return { saved: 0, errors: 0 }; } };
    const empty = await publishTaskOutputs(
      { prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "local" }, log: async (m) => { logs.push(m); }, incidental: true },
      deps,
    );
    fs.rmSync(path.join(workspace, "output"), { recursive: true });
    const missing = await publishTaskOutputs(
      { prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "local" }, log: async (m) => { logs.push(m); }, incidental: true },
      deps,
    );
    // A repository cloned with the alias "output" is a checkout, not output files.
    write(".git/HEAD", "ref: refs/heads/main");
    write("README.md", "# repo");
    const repo = await publishTaskOutputs(
      { prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "local" }, log: async (m) => { logs.push(m); }, incidental: true },
      deps,
    );
    assert.deepEqual(repo, { ok: true, saved: 0, uploaded: 0 });
    assert.deepEqual(empty, { ok: true, saved: 0, uploaded: 0 });
    assert.deepEqual(missing, { ok: true, saved: 0, uploaded: 0 });
    assert.equal(called, false);
    assert.deepEqual(logs, []);
  });

  it("logs a summary with the errors when some files couldn't be saved", async () => {
    write("a.txt", "x");
    const logs: { m: string; level?: string }[] = [];
    const res = await publishTaskOutputs(
      { prisma: {}, taskId: "t1", title: "T", workspacePath: workspace, output: { mode: "local" }, log: async (m, level) => { logs.push({ m, level }); }, incidental: true },
      { upload: realDeps.upload, save: async () => ({ saved: 1, errors: 2, folderName: "T/v2" }) },
    );
    assert.equal(res.ok, false);
    const last = logs[logs.length - 1];
    assert.equal(last.level, "error");
    assert.equal(last.m, 'Published output files: 1 to Files → Task outputs → "T/v2". Errors: 2 files couldn\'t be saved to Files');
  });
});

describe("needsOutputBackfill", () => {
  const base = { outputType: "result", status: "completed", savedFileCount: 0, hasOutputFiles: true };
  it("picks finished result/repository tasks with unpublished output/ files", () => {
    assert.equal(needsOutputBackfill(base), true);
    assert.equal(needsOutputBackfill({ ...base, outputType: "repository", status: "killed" }), true);
    assert.equal(needsOutputBackfill({ ...base, outputType: null }), true, "null outputType means repository");
  });
  it("skips file-based types, running tasks, tasks already in Files and empty output/", () => {
    assert.equal(needsOutputBackfill({ ...base, outputType: "file" }), false);
    assert.equal(needsOutputBackfill({ ...base, outputType: "video" }), false);
    assert.equal(needsOutputBackfill({ ...base, status: "running" }), false);
    assert.equal(needsOutputBackfill({ ...base, savedFileCount: 3 }), false);
    assert.equal(needsOutputBackfill({ ...base, hasOutputFiles: false }), false);
  });
});
