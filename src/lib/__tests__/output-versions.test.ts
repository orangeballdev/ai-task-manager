/** Where each version of a task's output goes, and which one is the latest (pure rules). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  currentOutputCopies,
  latestOutputFolder,
  outputFolderLabel,
  outputFolderOfVersion,
  outputTaskFolderName,
  outputVersionFolderName,
  planOutputVersion,
  splitVersionPath,
  type OutputFolderRow,
} from "../output-versions";
import { buildVersionManifest, parseOutputManifest } from "../output-manifest";

const at = (n: number) => new Date(1_800_000_000_000 + n);
const folder = (id: string, name: string, n: number, extra: Partial<OutputFolderRow> = {}): OutputFolderRow =>
  ({ id, name, parentId: null, isFolder: true, createdAt: at(n), ...extra });
const file = (id: string, parentId: string, n = 0, extra: Partial<OutputFolderRow> = {}): OutputFolderRow =>
  ({ id, name: `${id}.txt`, parentId, isFolder: false, createdAt: at(n), ...extra });
const version = (id: string, v: number, extra: Partial<OutputFolderRow> = {}) => folder(id, `v${v}`, v, { parentId: "task", outputVersion: v, ...extra });

describe("version folders", () => {
  it("names the task folder after the task, without a version, and version folders vN", () => {
    assert.equal(outputTaskFolderName("  Manatees promo reels "), "Manatees promo reels");
    assert.equal(outputTaskFolderName("   "), "Output");
    assert.equal(outputVersionFolderName(3), "v3");
  });

  it("the latest is the highest version, whatever it's called or when it was created", () => {
    const rows = [folder("task", "Reels", 0), version("b", 10, { createdAt: at(1), name: "approved" }), version("a", 9, { createdAt: at(50) }), file("x", "a")];
    assert.equal(latestOutputFolder(rows)?.id, "b");
    assert.equal(outputFolderOfVersion(rows, 9)?.id, "a");
    assert.equal(outputFolderOfVersion(rows, 4), null);
    assert.equal(outputFolderLabel(rows, rows[1]), "Reels/approved");
  });

  it("still finds the latest of the older one-folder-per-run layout", () => {
    const rows = [folder("r1", "Reels", 1), folder("r2", "Reels (v2)", 2), file("x", "r2")];
    assert.equal(latestOutputFolder(rows)?.id, "r2");
    assert.equal(outputFolderLabel(rows, rows[1]), "Reels (v2)");
    assert.equal(latestOutputFolder([]), null);
  });

  it("an agent's own v1/ folder isn't mistaken for a version", () => {
    const rows = [folder("task", "Reels", 0), version("one", 1), folder("own", "v7", 5, { parentId: "one" })];
    assert.equal(latestOutputFolder(rows)?.id, "one");
  });
});

describe("planOutputVersion", () => {
  it("starts at v1 and goes one past the highest, never reusing a number", () => {
    assert.deepEqual(planOutputVersion([], "Reels"), { version: 1, replacesId: null, taskFolderId: null, adopt: [] });
    const rows = [folder("task", "Reels", 0), version("a", 1), file("x", "a"), version("c", 3), file("y", "c")];
    assert.deepEqual(planOutputVersion(rows, "Renamed since"), { version: 4, replacesId: null, taskFolderId: "task", adopt: [] });
  });

  it("replaces an unfinished latest version, unless it's protected", () => {
    const rows = (extra: Partial<OutputFolderRow>) => [folder("task", "Reels", 0), version("a", 1), version("b", 2, { outputPending: true, ...extra })];
    assert.deepEqual(planOutputVersion(rows({}), "Reels"), { version: 2, replacesId: "b", taskFolderId: "task", adopt: [] });
    assert.equal(planOutputVersion(rows({ protected: true }), "Reels").version, 3);
    assert.equal(planOutputVersion([...rows({}), file("x", "b", 0, { protected: true })], "Reels").replacesId, null);
  });

  it("moves older-layout folders in as v1, v2, … but leaves renamed ones alone", () => {
    const rows = [
      folder("r1", "Reels", 1), file("a", "r1"),
      folder("r2", "Reels (v2)", 2), file("b", "r2"),
      folder("mine", "Client picks", 3), file("c", "mine"),
    ];
    const plan = planOutputVersion(rows, "Reels");
    assert.deepEqual(plan.adopt, [{ id: "r1", version: 1 }, { id: "r2", version: 2 }]);
    assert.equal(plan.version, 4);
    assert.equal(plan.taskFolderId, null);
  });

  it("counts versions that only exist in remote storage", () => {
    assert.equal(planOutputVersion([], "Reels", { version: 2 }).version, 3);
    assert.equal(planOutputVersion([], "Reels", { version: 2, pending: true }).version, 2);
    assert.equal(planOutputVersion([], "Reels", {}).version, 2, "an upload from before versions were numbered is v1");
  });
});

describe("resolving paths", () => {
  it("reads a leading version off a path", () => {
    assert.deepEqual(splitVersionPath("v2/cuts/promo.mp4"), { version: 2, path: "cuts/promo.mp4" });
    for (const p of ["promo.mp4", "v0/a", "v2", "v2/", "version/a"]) assert.equal(splitVersionPath(p), null, p);
  });

  it("uses only the newest copy when Files and the bucket hold different versions", () => {
    assert.deepEqual(currentOutputCopies(2, 2), { saved: true, remote: true });
    assert.deepEqual(currentOutputCopies(1, 2), { saved: false, remote: true });
    assert.deepEqual(currentOutputCopies(3, 2), { saved: true, remote: false });
    assert.deepEqual(currentOutputCopies(null, 2), { saved: true, remote: true });
  });
});

describe("buildVersionManifest", () => {
  it("keeps the agent's entries, adds the version, and matches the files that are there", () => {
    const text = buildVersionManifest({
      version: 2,
      files: ["promo.mp4", "promo.srt", "manifest.json"],
      existing: JSON.stringify({ note: "hi", version: 1, deliverables: [{ file: "promo.mp4", type: "edit", title: "Promo" }, { file: "gone.mp4", type: "edit" }] }),
    })!;
    assert.deepEqual(JSON.parse(text), {
      note: "hi", version: 2,
      deliverables: [{ file: "promo.mp4", type: "edit", title: "Promo" }, { file: "promo.srt", type: "subtitles" }],
    });
    const parsed = parseOutputManifest(text, ["promo.mp4", "promo.srt"]);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.warnings, []);
  });

  it("writes one when the agent didn't, and leaves other kinds of manifest.json alone", () => {
    assert.deepEqual(JSON.parse(buildVersionManifest({ version: 1, files: ["report.md"] })!), { version: 1, deliverables: [{ file: "report.md", type: "other" }] });
    assert.equal(buildVersionManifest({ version: 1, files: ["index.html"], existing: `{"name":"My app","icons":[]}` }), null);
    assert.equal(buildVersionManifest({ version: 1, files: ["index.html"], existing: "{oops" }), null);
  });
});
