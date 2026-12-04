import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getFileExt, getFileKind, getFileKindLabel } from "../file-kinds";
import { countWrappedLines, middleTruncate, ELLIPSIS } from "../middle-truncate";
import { nextFileSort, parseFileSort, sortFileEntries } from "../file-sort";

describe("getFileKind", () => {
  it("recognises folders before anything else", () => {
    assert.equal(getFileKind({ name: "FFmpeg", isFolder: true }), "folder");
    assert.equal(getFileKind({ name: "clip.mp4", isFolder: true }), "folder");
  });

  it("picks the kind from the extension", () => {
    assert.equal(getFileKind({ name: "take 2.MOV" }), "video");
    assert.equal(getFileKind({ name: "voice.m4a" }), "audio");
    assert.equal(getFileKind({ name: "brief.pdf" }), "pdf");
    assert.equal(getFileKind({ name: "notes.md" }), "markdown");
    assert.equal(getFileKind({ name: "index.ts" }), "code");
    assert.equal(getFileKind({ name: "captions.srt" }), "subtitles");
    assert.equal(getFileKind({ name: "data.csv" }), "spreadsheet");
    assert.equal(getFileKind({ name: "s3gen.safetensors" }), "model");
    assert.equal(getFileKind({ name: "deck.slides.md" }), "slideshow");
  });

  it("falls back to the MIME type, then other", () => {
    assert.equal(getFileKind({ name: "recording", mimeType: "video/mp4" }), "video");
    assert.equal(getFileKind({ name: "blob", mimeType: "audio/mpeg" }), "audio");
    assert.equal(getFileKind({ name: "Notes" }), "other");
  });

  it("keeps dotfile extensions", () => {
    assert.equal(getFileExt(".env"), "env");
    assert.equal(getFileExt("README"), "");
  });
});

describe("getFileKindLabel", () => {
  it("describes files Finder-style", () => {
    assert.equal(getFileKindLabel({ name: "a", isFolder: true }), "Folder");
    assert.equal(getFileKindLabel({ name: "shot.png" }), "PNG image");
    assert.equal(getFileKindLabel({ name: "clip.mp4" }), "MP4 video");
    assert.equal(getFileKindLabel({ name: "song.mp3" }), "MP3 audio");
    assert.equal(getFileKindLabel({ name: "notes.txt" }), "Plain text");
    assert.equal(getFileKindLabel({ name: "weird.xyz" }), "XYZ file");
    assert.equal(getFileKindLabel({ name: "Notes" }), "Document");
  });
});

// Every character is 10px wide.
const mono = (s: string) => Array.from(s).length * 10;

describe("countWrappedLines", () => {
  it("wraps at spaces and hyphens", () => {
    assert.equal(countWrappedLines("hello world", 110, mono), 1);
    assert.equal(countWrappedLines("hello world", 60, mono), 2);
    assert.equal(countWrappedLines("speech-to-text", 70, mono), 2);
  });

  it("breaks a word longer than a line anywhere", () => {
    assert.equal(countWrappedLines("abcdefghij", 40, mono), 3);
  });
});

describe("middleTruncate", () => {
  it("leaves a name that fits alone", () => {
    assert.equal(middleTruncate("short.mp4", 200, 1, mono), "short.mp4");
  });

  it("keeps the start and the end of a long name", () => {
    const out = middleTruncate("Screen Recording 2026-11-30 at 11.42.07.mov", 150, 1, mono);
    assert.ok(out.includes(ELLIPSIS));
    assert.ok(out.startsWith("Screen"));
    assert.ok(out.endsWith(".mov"));
    assert.ok(mono(out) <= 150);
  });

  it("uses every allowed line before shortening", () => {
    const name = "Speech-to-text (small.en)";
    assert.equal(middleTruncate(name, 150, 2, mono), name);
    const out = middleTruncate("a-very-long-folder-name-that-goes-on-and-on.final.zip", 100, 2, mono);
    assert.ok(out.includes(ELLIPSIS));
    assert.ok(out.endsWith(".zip"));
    assert.ok(countWrappedLines(out, 100, mono) <= 2);
  });
});

describe("sortFileEntries", () => {
  const entries = [
    { name: "b.mp4", isFolder: false, size: 300, updatedAt: "2026-01-02T00:00:00Z" },
    { name: "Task outputs", isFolder: true, virtual: true },
    { name: "file10.txt", isFolder: false, size: 10, updatedAt: "2026-01-03T00:00:00Z" },
    { name: "Zeta", isFolder: true, updatedAt: "2026-01-01T00:00:00Z" },
    { name: "file9.txt", isFolder: false, size: 20, updatedAt: "2026-01-01T00:00:00Z" },
  ];
  const names = (list: { name: string }[]) => list.map((e) => e.name);

  it("keeps the server's order without a sort", () => {
    assert.deepEqual(names(sortFileEntries(entries, null)), names(entries));
  });

  it("sorts naturally by name, folders first, virtual folders first of all", () => {
    assert.deepEqual(names(sortFileEntries(entries, { key: "name", dir: "asc" })), ["Task outputs", "Zeta", "b.mp4", "file9.txt", "file10.txt"]);
    assert.deepEqual(names(sortFileEntries(entries, { key: "name", dir: "desc" })), ["Task outputs", "Zeta", "file10.txt", "file9.txt", "b.mp4"]);
  });

  it("sorts by size and date", () => {
    assert.deepEqual(names(sortFileEntries(entries, { key: "size", dir: "desc" })).slice(2), ["b.mp4", "file9.txt", "file10.txt"]);
    assert.deepEqual(names(sortFileEntries(entries, { key: "modified", dir: "desc" })).slice(2), ["file10.txt", "b.mp4", "file9.txt"]);
  });

  it("toggles direction on a second click and parses what it stores", () => {
    assert.deepEqual(nextFileSort(null, "name"), { key: "name", dir: "asc" });
    assert.deepEqual(nextFileSort({ key: "name", dir: "asc" }, "name"), { key: "name", dir: "desc" });
    assert.deepEqual(nextFileSort({ key: "name", dir: "asc" }, "size"), { key: "size", dir: "desc" });
    assert.deepEqual(parseFileSort("kind:asc"), { key: "kind", dir: "asc" });
    assert.equal(parseFileSort("bogus:asc"), null);
    assert.equal(parseFileSort(null), null);
  });
});
