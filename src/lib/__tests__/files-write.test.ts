// Pure rules behind writing to Files from the API and MCP (src/lib/files-write.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { baseName, cleanEntryName, freeEntryName, writableFolderPath } from "../files-write";

describe("cleanEntryName", () => {
  it("trims and refuses separators, dot names and control characters", () => {
    assert.equal(cleanEntryName("  clip.mp4 "), "clip.mp4");
    assert.equal(cleanEntryName("a/b"), null);
    assert.equal(cleanEntryName("a\\b"), null);
    assert.equal(cleanEntryName(".."), null);
    assert.equal(cleanEntryName(""), null);
    assert.equal(cleanEntryName("a\nb"), null);
    assert.equal(cleanEntryName(42), null);
  });
});

describe("writableFolderPath", () => {
  it("splits a path, accepting files/ and leading slashes", () => {
    assert.deepEqual(writableFolderPath("Footage/2026-12 Lisbon"), { ok: true, parts: ["Footage", "2026-12 Lisbon"] });
    assert.deepEqual(writableFolderPath("/files/Footage/"), { ok: true, parts: ["Footage"] });
    assert.deepEqual(writableFolderPath(""), { ok: true, parts: [] });
    assert.deepEqual(writableFolderPath(undefined), { ok: true, parts: [] });
  });
  it("refuses the virtual folders, '..' and non-strings", () => {
    assert.equal(writableFolderPath("Task outputs/x").ok, false);
    assert.equal(writableFolderPath("agent tools").ok, false);
    assert.equal(writableFolderPath("a/../b").ok, false);
    assert.equal(writableFolderPath(5).ok, false);
    assert.equal(writableFolderPath(Array(40).fill("a").join("/")).ok, false);
  });
});

describe("freeEntryName", () => {
  it("adds (n) before the extension until the name is free", () => {
    assert.equal(freeEntryName("a.mp4", new Set()), "a.mp4");
    assert.equal(freeEntryName("a.mp4", new Set(["a.mp4", "a (1).mp4"])), "a (2).mp4");
    assert.equal(freeEntryName("notes", new Set(["notes"])), "notes (1)");
    assert.equal(freeEntryName(".env", new Set([".env"])), ".env (1)");
  });
});

describe("baseName", () => {
  it("takes the last segment of either separator", () => {
    assert.equal(baseName("/home/me/DJI_0001.MP4"), "DJI_0001.MP4");
    assert.equal(baseName("C:\\clips\\take 2.mov"), "take 2.mov");
  });
});
