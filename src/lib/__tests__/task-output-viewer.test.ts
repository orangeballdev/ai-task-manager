import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import {
  ancestorFolders,
  buildOutputTree,
  chooseOutputSource,
  formatJsonPreview,
  isTextPreview,
  outputFileUrls,
  outputFolderLinks,
  outputPreviewKind,
  tokenizeJson,
  truncateText,
  type OutputTreeFolder,
  type OutputViewerFile,
} from "../task-output-viewer";
import { listDirFiles } from "../output-dir-listing";

function file(p: string, size: number | null = 10): OutputViewerFile {
  return { path: p, name: p.split("/").pop()!, size, mimeType: null, location: "files", url: `/u/${p}`, downloadUrl: `/d/${p}` };
}

test("chooseOutputSource prefers the live workspace only while the task is active", () => {
  const counts = { savedCount: 2, workspaceCount: 3, remoteCount: 0 };
  assert.equal(chooseOutputSource({ status: "running", ...counts }), "workspace");
  assert.equal(chooseOutputSource({ status: "awaiting_approval", ...counts }), "workspace");
  assert.equal(chooseOutputSource({ status: "completed", ...counts }), "files");
  assert.equal(chooseOutputSource({ status: "failed", savedCount: 0, workspaceCount: 1, remoteCount: 0 }), "workspace");
  assert.equal(chooseOutputSource({ status: "running", savedCount: 1, workspaceCount: 0, remoteCount: 0 }), "files");
  assert.equal(chooseOutputSource({ status: "completed", savedCount: 0, workspaceCount: 0, remoteCount: 4 }), "remote");
  assert.equal(chooseOutputSource({ status: "completed", savedCount: 0, workspaceCount: 0, remoteCount: 0 }), null);
});

test("outputFileUrls points at the existing endpoints, encoding paths", () => {
  assert.deepEqual(outputFileUrls("t1", { path: "a b/x.md", location: "files", fileId: "f1" }), {
    url: "/api/files/f1/download?inline=1",
    downloadUrl: "/api/files/f1/download",
  });
  assert.deepEqual(outputFileUrls("t1", { path: "a b/x.md", location: "workspace" }), {
    url: "/api/tasks/t1/files/raw?path=output%2Fa%20b%2Fx.md&inline=1",
    downloadUrl: "/api/tasks/t1/files/raw?path=output%2Fa%20b%2Fx.md",
  });
  const remote = outputFileUrls("t1", { path: "v/final.mp4", location: "remote" });
  assert.equal(remote.url, "/api/tasks/t1/remote-files?path=v%2Ffinal.mp4");
  assert.equal(remote.downloadUrl, remote.url);
});

test("outputFolderLinks offers Files when a run was saved and the workspace while live", () => {
  assert.deepEqual(outputFolderLinks("t1", { source: "files", folderId: "fold" }), { filesHref: "/files?folder=fold", workspaceHref: null });
  assert.deepEqual(outputFolderLinks("t1", { source: "workspace", folderId: null }), {
    filesHref: null,
    workspaceHref: "/tasks/t1/files?path=output",
  });
});

test("outputPreviewKind picks a renderer per type", () => {
  const cases: [string, string | null, string][] = [
    ["README.md", null, "markdown"],
    ["deck.slides", null, "markdown"],
    ["data.csv", null, "csv"],
    ["data.tsv", null, "csv"],
    ["out.json", null, "json"],
    ["main.ts", null, "code"],
    ["config.yaml", null, "code"],
    ["notes.txt", null, "text"],
    ["captions.srt", null, "code"],
    ["index.html", null, "html"],
    ["page", "text/html", "html"],
    ["logo.svg", null, "image"],
    ["shot.png", null, "image"],
    ["raw.heic", null, "binary"],
    ["clip.mp4", null, "video"],
    ["clip.mkv", null, "binary"],
    ["voice.wav", null, "audio"],
    ["doc.pdf", null, "pdf"],
    ["bundle.zip", null, "binary"],
    ["model.safetensors", null, "binary"],
    ["Makefile", null, "text"],
    ["mystery.xyz", "text/plain", "text"],
  ];
  for (const [name, mime, kind] of cases) assert.equal(outputPreviewKind(name, mime), kind, name);
  assert.equal(isTextPreview("html"), true);
  assert.equal(isTextPreview("image"), false);
});

test("truncateText cuts on a UTF-8 character boundary", () => {
  assert.deepEqual(truncateText("hello", 10), { text: "hello", truncated: false });
  assert.deepEqual(truncateText("hello", 3), { text: "hel", truncated: true });
  // "é" is two bytes: cutting in its middle drops it rather than leaving a broken character.
  assert.deepEqual(truncateText("aé", 2), { text: "a", truncated: true });
});

test("formatJsonPreview pretty-prints valid JSON and leaves the rest alone", () => {
  assert.equal(formatJsonPreview('{"a":1}'), '{\n  "a": 1\n}');
  assert.equal(formatJsonPreview('{"a":1}\n{"a":2}'), '{"a":1}\n{"a":2}');
});

test("tokenizeJson classifies tokens and round-trips the text", () => {
  const text = '{\n  "name": "x \\"q\\"",\n  "n": -1.5e3,\n  "ok": true,\n  "v": null\n}';
  const tokens = tokenizeJson(text);
  assert.equal(tokens.map((t) => t.text).join(""), text);
  assert.deepEqual(
    tokens.filter((t) => t.kind !== "plain").map((t) => [t.kind, t.text]),
    [
      ["key", '"name"'],
      ["string", '"x \\"q\\""'],
      ["key", '"n"'],
      ["number", "-1.5e3"],
      ["key", '"ok"'],
      ["literal", "true"],
      ["key", '"v"'],
      ["literal", "null"],
    ],
  );
});

test("buildOutputTree nests folders first, sorted, with totals", () => {
  const tree = buildOutputTree([file("z.txt", 1), file("b/2.txt", 5), file("a/deep/1.txt", 3), file("b/1.txt", null), file("a/0.txt", 2)]);
  assert.deepEqual(tree.map((n) => `${n.type}:${n.path}`), ["folder:a", "folder:b", "file:z.txt"]);
  const a = tree[0] as OutputTreeFolder;
  assert.deepEqual(a.children.map((n) => `${n.type}:${n.path}`), ["folder:a/deep", "file:a/0.txt"]);
  assert.equal(a.size, 5);
  assert.equal(a.fileCount, 2);
  const b = tree[1] as OutputTreeFolder;
  assert.deepEqual(b.children.map((n) => n.name), ["1.txt", "2.txt"]);
  assert.equal(b.size, 5);
});

test("ancestorFolders lists every parent of a path", () => {
  assert.deepEqual(ancestorFolders("a/b/c.txt"), ["a", "a/b"]);
  assert.deepEqual(ancestorFolders("c.txt"), []);
});

test("listDirFiles walks a directory, skips symlinks and honours its caps", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "output-viewer-"));
  try {
    fs.mkdirSync(path.join(dir, "sub", "deeper"), { recursive: true });
    fs.writeFileSync(path.join(dir, "b.txt"), "bb");
    fs.writeFileSync(path.join(dir, "a.md"), "a");
    fs.writeFileSync(path.join(dir, "sub", "c.json"), "{}");
    fs.writeFileSync(path.join(dir, "sub", "deeper", "d.txt"), "dddd");
    fs.symlinkSync("/etc/hostname", path.join(dir, "link.txt"));

    const all = await listDirFiles(dir);
    assert.deepEqual(all, {
      files: [
        { path: "a.md", size: 1 },
        { path: "b.txt", size: 2 },
        { path: "sub/c.json", size: 2 },
        { path: "sub/deeper/d.txt", size: 4 },
      ],
      truncated: false,
    });

    const capped = await listDirFiles(dir, { maxFiles: 2 });
    assert.equal(capped.files.length, 2);
    assert.equal(capped.truncated, true);

    const shallow = await listDirFiles(dir, { maxDepth: 1 });
    assert.deepEqual(shallow.files.map((f) => f.path), ["a.md", "b.txt", "sub/c.json"]);
    assert.equal(shallow.truncated, true);

    assert.deepEqual(await listDirFiles(path.join(dir, "missing")), { files: [], truncated: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
