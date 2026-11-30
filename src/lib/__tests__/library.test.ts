import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildLibraryPrompt, libraryFilesForWorkload, parseLibraryFields, parseLibraryWorkloads } from "../library";

const files = [
  { id: "1", name: "ggml-small.en.bin", description: "Whisper small.en for whisper.cpp.\nEnglish speech.", workloads: '["video"]', size: 487_601_967 },
  { id: "2", name: "brand.pdf", description: "", workloads: null, size: 2048 },
];

describe("library", () => {
  it("validates editable fields", () => {
    assert.deepEqual(parseLibraryFields({ name: "a.bin", description: "  hi  ", workloads: ["video", "video"] }, ["video", "coding"]), {
      ok: true, value: { name: "a.bin", description: "hi", workloads: '["video"]' },
    });
    assert.deepEqual(parseLibraryFields({ workloads: [] }, ["video"]), { ok: true, value: { workloads: null } });
    assert.deepEqual(parseLibraryFields({ workloads: null }, ["video"]), { ok: true, value: { workloads: null } });
    assert.equal(parseLibraryFields({ name: "../etc/passwd" }).ok, false);
    assert.equal(parseLibraryFields({ name: ".hidden" }).ok, false);
    assert.equal(parseLibraryFields({ description: "x".repeat(1001) }).ok, false);
    assert.equal(parseLibraryFields({ workloads: ["nope"] }, ["video"]).ok, false);
    assert.equal(parseLibraryFields({ workloads: "video" }, ["video"]).ok, false);
  });

  it("offers each workload only its files", () => {
    assert.deepEqual(parseLibraryWorkloads('["video"]'), ["video"]);
    assert.equal(parseLibraryWorkloads(null), null);
    assert.deepEqual(libraryFilesForWorkload(files, "video").map((f) => f.id), ["1", "2"]);
    assert.deepEqual(libraryFilesForWorkload(files, "coding").map((f) => f.id), ["2"]);
    assert.deepEqual(libraryFilesForWorkload(files, null).map((f) => f.id), ["2"]);
  });

  it("lists files by absolute path with their descriptions", () => {
    const prompt = buildLibraryPrompt(files, (f) => `/data/attachments/library/${f.id}/${f.name}`);
    assert.match(prompt, /^## Library files/);
    assert.match(prompt, /- `\/data\/attachments\/library\/1\/ggml-small\.en\.bin` \(465 MB\) — Whisper small\.en for whisper\.cpp\. English speech\./);
    assert.match(prompt, /- `\/data\/attachments\/library\/2\/brand\.pdf` \(2\.0 KB\)$/m);
    assert.match(prompt, /don't modify, move or delete them/);
    assert.equal(buildLibraryPrompt([], () => ""), "");
  });
});
