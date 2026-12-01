import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildFileRequestsSection,
  buildFilesIndex,
  buildReferencedFilesSection,
  fileRefPath,
  fileRefPathForRow,
  findFileReferences,
  isSafeRefPath,
  parseFileRequests,
  resolveFileRequest,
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
  { id: "ai", name: "Ai reference", parentId: null, isFolder: true },
  { id: "rec", name: "reference_v2.m4a", parentId: "ai", isFolder: false },
  { id: "clips", name: "clips", parentId: "ai", isFolder: true },
  { id: "clip", name: "intro.mp4", parentId: "clips", isFolder: false },
  { id: "brief", name: "brief.pdf", parentId: null, isFolder: false },
  { id: "notes", name: "Notes", parentId: null, isFolder: false },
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

describe("findFileReferences without the files/ prefix", () => {
  it("finds a nested path the way people type it and stages it under files/", () => {
    const refs = findFileReferences("Use my reference recording, `Ai reference/reference_v2.m4a`, for pacing.", rows);
    assert.deepEqual(refs, [{ id: "rec", path: "files/Ai reference/reference_v2.m4a", isFolder: false, mentioned: "Ai reference/reference_v2.m4a" }]);
  });
  it("finds nested folders and root files with an extension", () => {
    assert.deepEqual(findFileReferences("cut from Ai reference/clips, per brief.pdf", rows).map((r) => r.id), ["clips", "brief"]);
  });
  it("ignores bare root folders, extensionless root files and paths inside other paths", () => {
    assert.deepEqual(findFileReferences("Designs are in Notes. See Ai reference.", rows), []);
    assert.deepEqual(findFileReferences("src/Ai reference/reference_v2.m4a", rows), []);
  });
  it("keeps the files/ form and doesn't duplicate it", () => {
    const refs = findFileReferences("files/Ai reference/reference_v2.m4a and Ai reference/reference_v2.m4a", rows);
    assert.deepEqual(refs, [{ id: "rec", path: "files/Ai reference/reference_v2.m4a", isFolder: false }]);
  });
});

describe("parseFileRequests", () => {
  it("accepts strings, {path} objects and {files: [...]}", () => {
    assert.deepEqual(parseFileRequests(["a.m4a", { path: "b/c.png" }, " a.m4a ", 3]).requests, ["a.m4a", "b/c.png"]);
    assert.deepEqual(parseFileRequests({ files: ["x"] }).requests, ["x"]);
  });
  it("reports malformed or empty requests", () => {
    assert.ok(parseFileRequests("nope").error);
    assert.ok(parseFileRequests([]).error);
  });
});

describe("resolveFileRequest", () => {
  const resolved = (req: string) => {
    const r = resolveFileRequest(req, rows);
    return r.ok ? r.ref.path : null;
  };
  it("resolves exact paths with or without files/", () => {
    assert.equal(resolved("Ai reference/reference_v2.m4a"), "files/Ai reference/reference_v2.m4a");
    assert.equal(resolved("files/Ai reference/reference_v2.m4a"), "files/Ai reference/reference_v2.m4a");
    assert.equal(resolved("./files/Designs/logo.png"), "files/Designs/logo.png");
  });
  it("ignores case and falls back to a unique file name", () => {
    assert.equal(resolved("AI Reference/Reference_V2.m4a"), "files/Ai reference/reference_v2.m4a");
    assert.equal(resolved("reference_v2.m4a"), "files/Ai reference/reference_v2.m4a");
    assert.equal(resolved("Old stuff/intro.mp4"), "files/Ai reference/clips/intro.mp4");
  });
  it("explains misses with similar names", () => {
    const r = resolveFileRequest("Ai reference/reference_v3.m4a", rows);
    assert.equal(r.ok, false);
    if (!r.ok) assert.deepEqual(r.suggestions, []);
    const s = resolveFileRequest("reference.wav", rows);
    assert.equal(s.ok, false);
    if (!s.ok) assert.ok(s.suggestions.includes("files/Ai reference/reference_v2.m4a"));
  });
});

describe("buildFilesIndex / buildFileRequestsSection", () => {
  it("lists every file by its files/ path", () => {
    const index = buildFilesIndex(rows.map((r) => ({ ...r, size: r.id === "rec" ? 1024 : null })));
    assert.match(index, /^files\/Ai reference\/reference_v2\.m4a\t1\.0 KB$/m);
    assert.match(index, /^files\/Designs\/logo\.png$/m);
    assert.doesNotMatch(index, /^files\/Designs$/m);
  });
  it("only adds the prompt section when the user has files", () => {
    assert.equal(buildFileRequestsSection(0), "");
    assert.match(buildFileRequestsSection(3), /\.file-requests\.json/);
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
    assert.match(buildReferencedFilesSection([{ path: "files/A/b.m4a", size: 1, mentioned: "A/b.m4a" }]), /mentioned as `A\/b\.m4a`/);
  });
});
