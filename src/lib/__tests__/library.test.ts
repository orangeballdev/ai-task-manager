import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildLibraryPrompt,
  buildLibrarySaveSection,
  LIBRARY_SAVE_FILE,
  libraryFilesForWorkload,
  MAX_LIBRARY_SAVES,
  parseLibraryFields,
  parseLibrarySaveRequests,
  parseLibraryWorkloads,
  planLibrarySave,
} from "../library";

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

  describe("agent saves (.library-save.json)", () => {
    const known = ["video", "coding"];

    it("parses entries, defaulting the name to the file's own", () => {
      const raw = JSON.stringify([
        { path: "./work/clone/joe_voice_conds.pt", description: " Joe's voice. Load with Conditionals.load(). ", workloads: ["video"] },
        { path: "output/ref.wav", name: "joe_reference_clean.wav", description: "Cleaned reference." },
      ]);
      assert.deepEqual(parseLibrarySaveRequests(raw, known), {
        requests: [
          { path: "work/clone/joe_voice_conds.pt", name: "joe_voice_conds.pt", description: "Joe's voice. Load with Conditionals.load().", workloads: '["video"]' },
          { path: "output/ref.wav", name: "joe_reference_clean.wav", description: "Cleaned reference.", workloads: null },
        ],
        warnings: [],
      });
    });

    it("drops unsafe or incomplete entries with a warning and keeps the rest", () => {
      const raw = JSON.stringify([
        { path: "../outside.bin", description: "x" },
        { path: "/etc/passwd", description: "x" },
        { path: "a/../../b", description: "x" },
        { path: "work/a.bin" },
        { path: "work/a.bin", name: "../a.bin", description: "x" },
        { path: "work/b.bin", description: "x", workloads: ["nope"] },
        { path: "work/c.bin", description: "c" },
        { path: "work/other/c.bin", description: "dup" },
        "nope",
      ]);
      const { requests, warnings } = parseLibrarySaveRequests(raw, known);
      assert.deepEqual(requests.map((r) => r.path), ["work/c.bin"]);
      assert.equal(warnings.length, 8);
      assert.match(warnings.join("\n"), /description is required/);
      assert.match(warnings.join("\n"), /listed twice/);
    });

    it("rejects a file that isn't a JSON array", () => {
      assert.equal(parseLibrarySaveRequests("{", known).requests.length, 0);
      assert.match(parseLibrarySaveRequests('{"path":"a"}', known).warnings[0], /JSON array/);
    });

    it("caps the number of saves", () => {
      const raw = JSON.stringify(Array.from({ length: MAX_LIBRARY_SAVES + 3 }, (_, i) => ({ path: `f${i}.bin`, description: "d" })));
      const { requests, warnings } = parseLibrarySaveRequests(raw, known);
      assert.equal(requests.length, MAX_LIBRARY_SAVES);
      assert.match(warnings[0], /Only the first/);
    });

    it("replaces what an agent saved, never the user's own upload", () => {
      assert.deepEqual(planLibrarySave(null), { action: "create" });
      assert.deepEqual(planLibrarySave({ id: "f1", sourceTaskId: "t1" }), { action: "replace", id: "f1" });
      assert.equal(planLibrarySave({ id: "f2", sourceTaskId: null }).action, "refuse");
      assert.equal(planLibrarySave({ id: "f3" }).action, "refuse");
    });

    it("tells the agent where output goes and how to save to the Library", () => {
      const s = buildLibrarySaveSection();
      assert.match(s, /Task outputs/);
      assert.match(s, /Agent tools/);
      assert.ok(s.includes(LIBRARY_SAVE_FILE));
    });
  });
});
