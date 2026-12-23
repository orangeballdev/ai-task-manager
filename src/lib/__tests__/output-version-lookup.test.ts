// Saving a revised task's output and looking its files up again, against a throwaway database:
// version folders, carried-over files, and paths that resolve to the latest version.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-output-versions-");
process.env.TASK_FILES_PATH = path.join(tmp.dir, "task-files");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let save: typeof import("../task-files-runtime").saveOutputDirToFiles;
let links: typeof import("../download-links-runtime");
let taskId = "";
const outputDir = path.join(tmp.dir, "output");
const ORIGIN = "https://tasks.example.com";

const write = (rel: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(outputDir, rel)), { recursive: true });
  fs.writeFileSync(path.join(outputDir, rel), content);
};
const publish = () => save({ prisma, taskId, title: "Manatee reels", outputDir, mode: "local", log: async () => {} });

before(async () => {
  prisma = (await import("../db")).prisma;
  save = (await import("../task-files-runtime")).saveOutputDirToFiles;
  links = await import("../download-links-runtime");
});
beforeEach(async () => {
  fs.rmSync(outputDir, { recursive: true, force: true });
  taskId = (await prisma.task.create({ data: { title: "Manatee reels", description: "x" } })).id;
});
after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("a revised task's output", () => {
  it("resolves paths to the latest version, and to an earlier one when asked", async () => {
    write("caption.md", "first");
    write("clips/reel.mp4", Buffer.alloc(100, 1));
    await publish();
    write("caption.md", "second");
    await publish();
    write("caption.md", "third");
    const third = await publish();
    assert.equal(third.folderName, "Manatee reels/v3");

    const outputs = await links.getTaskOutputs(taskId);
    assert.equal(outputs.savedFolder, "Manatee reels/v3");
    assert.equal(outputs.version, 3);
    assert.deepEqual(outputs.versions.map((v) => v.version), [1, 2, 3]);
    assert.deepEqual(links.summarizeOutputs(outputs).map((f) => f.path).sort(), ["caption.md", "clips/reel.mp4", "manifest.json"]);

    const read = async (p: string) => {
      const r = await links.readSavedOutput(taskId, p, 10_000);
      assert.ok(r.ok, `${p} is readable`);
      return r.content;
    };
    assert.equal(await read("output/caption.md"), "third");
    assert.equal(await read("v1/caption.md"), "first");
    assert.equal(await read("output/v2/caption.md"), "second");
    assert.equal(JSON.parse(await read("manifest.json")).version, 3);
    assert.equal(JSON.parse(await read("v1/manifest.json")).version, 1);
    assert.equal((await links.readSavedOutput(taskId, "v9/caption.md", 10_000)).ok, false);

    // The unchanged clip is in v3 as well, and its link serves v3's row.
    const link = await links.taskDownloadLink(taskId, "clips/reel.mp4", ORIGIN);
    assert.ok(link.ok);
    assert.equal(link.link.source, "files");
    assert.equal(link.link.size, 100);
    const clip = links.findSavedOutput(outputs, "clips/reel.mp4")!;
    const row = await prisma.file.findUnique({ where: { id: clip.fileId }, include: { parent: { include: { parent: true } } } });
    assert.equal(row.parent.parent.name, "v3");
  });

  it("keeps outputs saved in the older layout readable", async () => {
    for (const [name, text, day] of [["Manatee reels", "old", 1], ["Manatee reels (v2)", "newer", 2]] as const) {
      const f = await prisma.file.create({ data: { taskId, name, isFolder: true, taskOutput: true, createdAt: new Date(2026, 0, day) } });
      await prisma.file.create({ data: { taskId, parentId: f.id, name: "caption.md", content: text, size: text.length } });
    }
    const before = await links.readSavedOutput(taskId, "caption.md", 10_000);
    assert.ok(before.ok && before.content === "newer");
    assert.equal((await links.getTaskOutputs(taskId)).savedFolder, "Manatee reels (v2)");

    // The next save moves them in beside the new version.
    write("caption.md", "latest");
    assert.equal((await publish()).folderName, "Manatee reels/v3");
    const top = await prisma.file.findMany({ where: { taskId, parentId: null } });
    assert.deepEqual(top.map((r: { name: string }) => r.name), ["Manatee reels"]);
    for (const [p, text] of [["caption.md", "latest"], ["v1/caption.md", "old"], ["v2/caption.md", "newer"]]) {
      const r = await links.readSavedOutput(taskId, p, 10_000);
      assert.ok(r.ok && r.content === text, p);
    }
  });
});
