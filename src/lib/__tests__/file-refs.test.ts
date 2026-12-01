import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildReferencedFilesSection,
  fileRefPath,
  fileRefPathForRow,
  findFileReferences,
  isSafeRefPath,
  type FileTreeRow,
} from "../file-refs";

const rows: FileTreeRow[] = [
  { id: "designs", name: "Designs", parentId: null, isFolder: true },
  { id: "logo", name: "logo.png", parentId: "designs", isFolder: false },
  { id: "logo-bak", name: "logo.png.bak", parentId: "designs", isFolder: false },
  { id: "ref", name: "joe reference v2.mp4", parentId: "designs", isFolder: false },
  { id: "task", name: "Fix A/B test", parentId: null, isFolder: true },
  { id: "report", name: "report.md", parentId: "task", isFolder: false },
  { id: "design", name: "Design", parentId: null, isFolder: true },
];

describe("fileRefPath", () => {
  it("joins names under files/", () => {
    assert.equal(fileRefPath(["Designs", "logo.png"]), "files/Designs/logo.png");
  });
  it("walks a row's parents", () => {
    const map = new Map(rows.map((r) => [r.id, r]));
    assert.equal(fileRefPathForRow("ref", map), "files/Designs/joe reference v2.mp4");
    assert.equal(fileRefPathForRow("missing", map), null);
  });
});

describe("findFileReferences", () => {
  it("finds a file, including names with spaces", () => {
    const refs = findFileReferences("Use files/Designs/joe reference v2.mp4 as the reference.", rows);
    assert.deepEqual(refs, [{ id: "ref", path: "files/Designs/joe reference v2.mp4", isFolder: false }]);
  });
  it("prefers the longest matching name and tolerates trailing punctuation", () => {
    assert.deepEqual(findFileReferences("see files/Designs/logo.png.", rows).map((r) => r.id), ["logo"]);
    assert.deepEqual(findFileReferences("see `files/Designs/logo.png.bak`", rows).map((r) => r.id), ["logo-bak"]);
  });
  it("matches folder names containing slashes", () => {
    assert.deepEqual(findFileReferences("files/Fix A/B test/report.md", rows).map((r) => r.id), ["report"]);
  });
  it("references a folder, and drops files already inside it", () => {
    const refs = findFileReferences("files/Designs/logo.png and files/Designs", rows);
    assert.deepEqual(refs, [{ id: "designs", path: "files/Designs", isFolder: true }]);
  });
  it("doesn't match a shorter name inside a longer word", () => {
    assert.deepEqual(findFileReferences("files/Designs2", rows), []);
    assert.deepEqual(findFileReferences("files/Design", rows).map((r) => r.id), ["design"]);
  });
  it("ignores files/ inside other paths and unknown names", () => {
    assert.deepEqual(findFileReferences("src/files/Designs/logo.png myfiles/Designs", rows), []);
    assert.deepEqual(findFileReferences("files/Nope/logo.png", rows), []);
  });
  it("deduplicates", () => {
    assert.equal(findFileReferences("files/Designs/logo.png files/Designs/logo.png", rows).length, 1);
  });
});

describe("isSafeRefPath", () => {
  it("rejects traversal", () => {
    assert.equal(isSafeRefPath("files/Designs/logo.png"), true);
    assert.equal(isSafeRefPath("files/../etc/passwd"), false);
    assert.equal(isSafeRefPath("other/x"), false);
  });
});

describe("buildReferencedFilesSection", () => {
  it("is empty with no files and lists them otherwise", () => {
    assert.equal(buildReferencedFilesSection([]), "");
    assert.match(buildReferencedFilesSection([{ path: "files/Designs/logo.png", size: 2048 }]), /- files\/Designs\/logo\.png \(2\.0 KB\)/);
  });
});
