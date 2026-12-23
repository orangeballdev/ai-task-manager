import { test } from "node:test";
import assert from "node:assert/strict";
import {
  curlDownloadCommand,
  downloadFileName,
  downloadOffer,
  outputRelativePath,
  savedOutputFiles,
  shellQuote,
  signDownloadToken,
  verifyDownloadToken,
  type SavedFileRow,
} from "../download-links";
import { latestOutputFolder } from "../output-versions";

const SECRET = "test-secret";
const NOW = 1_800_000_000_000;

test("a signed token verifies to the same target until it expires", () => {
  const file = signDownloadToken({ kind: "file", fileId: "f1" }, SECRET, NOW + 1000);
  assert.deepEqual(verifyDownloadToken(file, SECRET, NOW), { kind: "file", fileId: "f1" });
  assert.equal(verifyDownloadToken(file, SECRET, NOW + 1000), null);

  const ws = signDownloadToken({ kind: "workspace", taskId: "t1", path: "output/a b.mp4" }, SECRET, NOW + 1000);
  assert.deepEqual(verifyDownloadToken(ws, SECRET, NOW), { kind: "workspace", taskId: "t1", path: "output/a b.mp4" });
});

test("a token signed with another secret, tampered with or malformed is refused", () => {
  const token = signDownloadToken({ kind: "file", fileId: "f1" }, SECRET, NOW + 1000);
  assert.equal(verifyDownloadToken(token, "other", NOW), null);

  const [, sig] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ k: "f", f: "f2", e: NOW + 1000 })).toString("base64url");
  assert.equal(verifyDownloadToken(`${forged}.${sig}`, SECRET, NOW), null);

  for (const bad of ["", "abc", ".", "a.b.c", `${token}x`]) assert.equal(verifyDownloadToken(bad, SECRET, NOW), null);
});

test("outputRelativePath accepts workspace-style and output-relative paths", () => {
  assert.equal(outputRelativePath("output/report.md"), "report.md");
  assert.equal(outputRelativePath("./output/sub/a.mp4"), "sub/a.mp4");
  assert.equal(outputRelativePath("report.md"), "report.md");
  assert.equal(outputRelativePath("/sub/a.mp4/"), "sub/a.mp4");
  assert.equal(outputRelativePath("output"), "");
});

const row = (id: string, parentId: string | null, name: string, isFolder = false, at = 0): SavedFileRow => ({
  id, parentId, name, isFolder, size: isFolder ? null : 10, mimeType: null, createdAt: new Date(NOW + at),
});

test("saved outputs come from the newest output folder, with nested paths", () => {
  const rows = [
    row("r1", null, "Edit", true, 0),
    row("a", "r1", "old.mp4"),
    row("r2", null, "Edit (v2)", true, 100),
    row("s", "r2", "sub", true),
    row("b", "s", "final.mp4"),
    row("c", "r2", "notes.md"),
  ];
  const root = latestOutputFolder(rows);
  assert.equal(root?.id, "r2");
  assert.deepEqual(savedOutputFiles(rows, "r2").map((f) => [f.fileId, f.path]), [["c", "notes.md"], ["b", "sub/final.mp4"]]);
  assert.equal(latestOutputFolder([]), null);
});

test("shell quoting and file names are safe", () => {
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(curlDownloadCommand("https://x/y?a=1&b=2", "a b.mp4"), `curl -fL -o 'a b.mp4' 'https://x/y?a=1&b=2'`);
  assert.equal(downloadFileName("sub/final.mp4"), "final.mp4");
  assert.equal(downloadFileName(".."), "download");
  assert.equal(downloadFileName(""), "download");
});

test("the download offer tells the assistant to ask first", () => {
  const text = downloadOffer("t1", [{ path: "a.mp4", size: 2048, location: "remote" }]);
  assert.match(text, /1 output file \(2\.0 KB in total\)/);
  assert.match(text, /Ask the user whether they want it downloaded/);
  assert.match(text, /get_download_url with id 't1'/);
  // The generated manifest isn't something to offer beside real files.
  const withManifest = [{ path: "a.mp4", size: 2048, location: "files" as const }, { path: "manifest.json", size: 90, location: "files" as const }];
  assert.match(downloadOffer("t1", withManifest), /1 output file \(2\.0 KB in total\)/);
});
