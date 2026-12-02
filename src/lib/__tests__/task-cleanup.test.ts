import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  attachmentFileNamesIn,
  deleteByStatusWhere,
  isDeleteByStatusChoice,
  normalizeDiskPath,
  planOutputDeletion,
  selectOrphanAttachments,
  selectOrphanTaskFiles,
  type OutputFileNode,
} from "../task-cleanup";

const A = "0f8fad5b-d9cb-469f-a165-70867728950e.png";
const B = "7c9e6679-7425-40de-944b-e07fc1f90ae7.jpg";
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-11-30T12:00:00Z");

function node(id: string, parentId: string | null, opts: Partial<OutputFileNode> = {}): OutputFileNode {
  return { id, parentId, protected: false, isFolder: false, size: 10, createdAt: new Date(NOW), ...opts };
}

describe("task cleanup: attachments", () => {
  it("reads attachment file names from Task.attachments, whatever the recorded directory", () => {
    const json = JSON.stringify([
      { id: "x", name: "shot.png", path: `/data/attachments/${A}` },
      { name: "other.jpg", path: `C:\\old\\attachments\\${B}` },
      { name: "no-path" },
      { name: "weird", path: "/etc/passwd" },
    ]);
    assert.deepEqual(attachmentFileNamesIn(json), [A, B]);
    assert.deepEqual(attachmentFileNamesIn("not json"), []);
    assert.deepEqual(attachmentFileNamesIn(null), []);
    assert.deepEqual(attachmentFileNamesIn('{"path":"x"}'), []);
  });

  it("only sweeps unreferenced, attachment-named files past the grace period", () => {
    const files = [
      { name: A, changedMs: NOW - 2 * 24 * HOUR }, // orphan, old → removed
      { name: B, changedMs: NOW - 2 * 24 * HOUR }, // still referenced
      { name: "1b4e28ba-2fa1-41d2-883f-0016d3cca427.png", changedMs: NOW - HOUR }, // too new (a form still being filled in)
      { name: "uploads", changedMs: 0 }, // not an attachment
      { name: "notes.txt", changedMs: 0 },
    ];
    assert.deepEqual(selectOrphanAttachments(files, new Set([B]), NOW), [A]);
  });
});

describe("task cleanup: output bytes on disk", () => {
  it("removes files no File row points at, after the grace period", () => {
    const files = [
      { name: "task1/video.mp4", changedMs: NOW - 2 * HOUR },
      { name: "task1/v2/video.mp4", changedMs: NOW - 2 * HOUR },
      { name: "task2/new.mp4", changedMs: NOW - 60_000 },
    ];
    const referenced = new Set(["task1/v2/video.mp4"].map(normalizeDiskPath));
    assert.deepEqual(selectOrphanTaskFiles(files, referenced, NOW), ["task1/video.mp4"]);
  });

  it("compares disk paths in one normal form", () => {
    assert.equal(normalizeDiskPath("task1\\v2\\a.mp4"), "task1/v2/a.mp4");
    assert.equal(normalizeDiskPath("/task1/./a.mp4"), "task1/a.mp4");
  });
});

describe("task cleanup: deleting output files", () => {
  it("deletes a task's whole output tree and adds up what goes", () => {
    const all = [
      node("out", null, { isFolder: true, size: null }),
      node("a", "out", { size: 100 }),
      node("sub", "out", { isFolder: true, size: null }),
      node("b", "sub", { size: 50 }),
      node("mine", null, { size: 1 }),
    ];
    const plan = planOutputDeletion(all, ["out"]);
    assert.deepEqual(plan.ids.sort(), ["a", "b", "out", "sub"]);
    assert.equal(plan.files, 2);
    assert.equal(plan.bytes, 150);
    assert.equal(plan.keptProtected, 0);
  });

  it("keeps protected files and every folder that holds one", () => {
    const all = [
      node("out", null, { isFolder: true, size: null }),
      node("a", "out", { size: 100 }),
      node("sub", "out", { isFolder: true, size: null }),
      node("keep", "sub", { protected: true, size: 7 }),
      node("b", "sub", { size: 50 }),
    ];
    const plan = planOutputDeletion(all, ["out"]);
    assert.deepEqual(plan.ids.sort(), ["a", "b"]);
    assert.equal(plan.files, 2);
    assert.equal(plan.keptProtected, 1);
  });

  it("keeps everything under a protected folder, even one above the output folder", () => {
    const all = [
      node("vault", null, { isFolder: true, protected: true, size: null }),
      node("out", "vault", { isFolder: true, size: null }),
      node("a", "out", { size: 100 }),
    ];
    const plan = planOutputDeletion(all, ["out"]);
    assert.deepEqual(plan.ids, []);
    assert.equal(plan.keptProtected, 1);
  });

  it("ignores roots that don't exist", () => {
    assert.deepEqual(planOutputDeletion([node("a", null)], ["gone"]), { ids: [], files: 0, bytes: 0, keptProtected: 0 });
  });
});

describe("task cleanup: delete by status", () => {
  it("accepts the menu's choices and never includes recurring templates", () => {
    assert.ok(isDeleteByStatusChoice("failed"));
    assert.ok(!isDeleteByStatusChoice("running"));
    assert.ok(!isDeleteByStatusChoice(undefined));
    assert.deepEqual(deleteByStatusWhere("all"), { isRecurringTemplate: false });
    assert.deepEqual(deleteByStatusWhere("killed"), { isRecurringTemplate: false, status: "killed" });
  });
});

describe("delete dialogs' output checkbox", () => {
  it("is only worth showing when there are deletable output files", async () => {
    const { hasDeletableOutputs } = await import("../../components/delete-outputs-option");
    assert.equal(hasDeletableOutputs({ files: 0, bytes: 0, keptProtected: 0 }), false);
    assert.equal(hasDeletableOutputs({ files: 0, bytes: 0, keptProtected: 3 }), false);
    assert.equal(hasDeletableOutputs({ files: 2, bytes: 100, keptProtected: 0 }), true);
  });

  it("describes what would go and what is kept", async () => {
    const { outputSummaryHint } = await import("../../components/delete-outputs-option");
    assert.match(outputSummaryHint({ files: 1, bytes: 10, keptProtected: 2 }), /^1 file, .*2 protected files are kept\./);
    assert.equal(outputSummaryHint(null), "Otherwise they stay in Files → Task outputs.");
  });
});
