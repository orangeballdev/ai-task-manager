import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAgentToolFilesPrompt,
  buildAgentToolSaveSection,
  AGENT_TOOLS_SAVE_FILE,
  agentToolFilesForWorkload,
  MAX_AGENT_TOOL_SAVES,
  parseAgentToolFields,
  parseAgentToolSaveRequests,
  parseAgentToolWorkloads,
  planAgentToolSave,
  parseAgentToolUploadLayout,
  libraryRowToAgentToolFile,
  LEGACY_LIBRARY_SAVE_FILE,
} from "../agent-tool-files";
import { groupAgentToolUploads, isSkippedUploadPath } from "../agent-tool-upload";

const files = [
  { id: "1", name: "ggml-small.en.bin", description: "Whisper small.en for whisper.cpp.\nEnglish speech.", workloads: '["video"]', size: 487_601_967 },
  { id: "2", name: "brand.pdf", description: "", workloads: null, size: 2048 },
];

describe("Agent tools reference files", () => {
  it("validates editable fields", () => {
    assert.deepEqual(parseAgentToolFields({ name: "a.bin", description: "  hi  ", workloads: ["video", "video"] }, ["video", "coding"]), {
      ok: true, value: { name: "a.bin", description: "hi", workloads: '["video"]' },
    });
    assert.deepEqual(parseAgentToolFields({ workloads: [] }, ["video"]), { ok: true, value: { workloads: null } });
    assert.deepEqual(parseAgentToolFields({ workloads: null }, ["video"]), { ok: true, value: { workloads: null } });
    assert.equal(parseAgentToolFields({ name: "../etc/passwd" }).ok, false);
    assert.equal(parseAgentToolFields({ name: ".hidden" }).ok, false);
    assert.equal(parseAgentToolFields({ description: "x".repeat(1001) }).ok, false);
    assert.equal(parseAgentToolFields({ workloads: ["nope"] }, ["video"]).ok, false);
    assert.equal(parseAgentToolFields({ workloads: "video" }, ["video"]).ok, false);
  });

  it("offers each workload only its files", () => {
    assert.deepEqual(parseAgentToolWorkloads('["video"]'), ["video"]);
    assert.equal(parseAgentToolWorkloads(null), null);
    assert.deepEqual(agentToolFilesForWorkload(files, "video").map((f) => f.id), ["1", "2"]);
    assert.deepEqual(agentToolFilesForWorkload(files, "coding").map((f) => f.id), ["2"]);
    assert.deepEqual(agentToolFilesForWorkload(files, null).map((f) => f.id), ["2"]);
  });

  it("lists files by absolute path with their descriptions", () => {
    const prompt = buildAgentToolFilesPrompt(files, (f) => `/data/attachments/agent-tools/${f.id}/${f.name}`);
    assert.match(prompt, /^## Agent tools files/);
    assert.match(prompt, /- `\/data\/attachments\/agent-tools\/1\/ggml-small\.en\.bin` \(465 MB\) — Whisper small\.en for whisper\.cpp\. English speech\./);
    assert.match(prompt, /- `\/data\/attachments\/agent-tools\/2\/brand\.pdf` \(2\.0 KB\)$/m);
    assert.match(prompt, /don't modify, move or delete them/);
    assert.equal(buildAgentToolFilesPrompt([], () => ""), "");
  });

  describe("agent saves (.library-save.json)", () => {
    const known = ["video", "coding"];

    it("parses entries, defaulting the name to the file's own", () => {
      const raw = JSON.stringify([
        { path: "./work/clone/joe_voice_conds.pt", description: " Joe's voice. Load with Conditionals.load(). ", workloads: ["video"] },
        { path: "output/ref.wav", name: "joe_reference_clean.wav", description: "Cleaned reference." },
      ]);
      assert.deepEqual(parseAgentToolSaveRequests(raw, known), {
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
      const { requests, warnings } = parseAgentToolSaveRequests(raw, known);
      assert.deepEqual(requests.map((r) => r.path), ["work/c.bin"]);
      assert.equal(warnings.length, 8);
      assert.match(warnings.join("\n"), /description is required/);
      assert.match(warnings.join("\n"), /listed twice/);
    });

    it("rejects a file that isn't a JSON array", () => {
      assert.equal(parseAgentToolSaveRequests("{", known).requests.length, 0);
      assert.match(parseAgentToolSaveRequests('{"path":"a"}', known).warnings[0], /JSON array/);
    });

    it("caps the number of saves", () => {
      const raw = JSON.stringify(Array.from({ length: MAX_AGENT_TOOL_SAVES + 3 }, (_, i) => ({ path: `f${i}.bin`, description: "d" })));
      const { requests, warnings } = parseAgentToolSaveRequests(raw, known);
      assert.equal(requests.length, MAX_AGENT_TOOL_SAVES);
      assert.match(warnings[0], /Only the first/);
    });

    it("replaces what an agent saved, never the user's own upload", () => {
      assert.deepEqual(planAgentToolSave(null), { action: "create" });
      assert.deepEqual(planAgentToolSave({ id: "f1", sourceTaskId: "t1" }), { action: "replace", id: "f1" });
      assert.equal(planAgentToolSave({ id: "f2", sourceTaskId: null }).action, "refuse");
      assert.equal(planAgentToolSave({ id: "f3" }).action, "refuse");
      // A folder is never overwritten by a file save, even one an agent saved.
      assert.equal(planAgentToolSave({ id: "f4", sourceTaskId: "t1", isFolder: true }).action, "refuse");
    });

    it("tells the agent where output goes and how to save to Agent tools", () => {
      const s = buildAgentToolSaveSection();
      assert.match(s, /Task outputs/);
      assert.match(s, /Agent tools/);
      assert.ok(s.includes(AGENT_TOOLS_SAVE_FILE));
      assert.ok(s.includes("CTM_AGENT_TOOLS_DIR"));
      assert.doesNotMatch(s, /Library/);
    });

    it("names the file it parsed in warnings (the old .library-save.json too)", () => {
      assert.match(parseAgentToolSaveRequests("{", known, LEGACY_LIBRARY_SAVE_FILE).warnings[0], /\.library-save\.json/);
    });
  });

  it("lists a folder with a trailing slash, its file count and size", () => {
    const prompt = buildAgentToolFilesPrompt(
      [{ id: "k", name: "bj-kit", isFolder: true, fileCount: 12, description: "Reel scripts", workloads: '["video"]', size: 4096 }],
      (f) => `/data/attachments/agent-tools/${f.id}/${f.name}`,
    );
    assert.match(prompt, /- `\/data\/attachments\/agent-tools\/k\/bj-kit\/` \(folder, 12 files, 4\.0 KB\) — Reel scripts/);
    assert.match(prompt, /Files → Agent tools/);
    assert.doesNotMatch(prompt, /library/i);
  });

  describe("upload layout", () => {
    it("takes one plain file", () => {
      assert.deepEqual(parseAgentToolUploadLayout([{ uploadId: "u1", path: "clip.mov" }]), {
        ok: true, value: { name: "clip.mov", isFolder: false, files: [{ uploadId: "u1", segments: ["clip.mov"] }] },
      });
    });

    it("takes a folder, keeping its structure", () => {
      const r = parseAgentToolUploadLayout([
        { uploadId: "u1", path: "bj-kit/scripts/reels/reel_link_av.py" },
        { uploadId: "u2", path: "bj-kit/README.md" },
      ]);
      assert.ok(r.ok);
      assert.equal(r.value.name, "bj-kit");
      assert.equal(r.value.isFolder, true);
      assert.deepEqual(r.value.files.map((f) => f.segments), [["bj-kit", "scripts", "reels", "reel_link_av.py"], ["bj-kit", "README.md"]]);
    });

    it("refuses escapes, dot-files, mixed roots, loose files together and duplicates", () => {
      for (const files of [
        [],
        "nope",
        [{ uploadId: "u1", path: "../etc/passwd" }],
        [{ uploadId: "u1", path: "kit/../../x" }],
        [{ uploadId: "u1", path: "kit/.env" }],
        [{ uploadId: "u1", path: "kit\\a.txt" }],
        [{ uploadId: "u1", path: "a/x.txt" }, { uploadId: "u2", path: "b/y.txt" }],
        [{ uploadId: "u1", path: "a/x.txt" }, { uploadId: "u2", path: "loose.txt" }],
        [{ uploadId: "u1", path: "one.txt" }, { uploadId: "u2", path: "two.txt" }],
        [{ uploadId: "u1", path: "a/x.txt" }, { uploadId: "u2", path: "a/x.txt" }],
        [{ uploadId: "u1", path: "a/x" }, { uploadId: "u2", path: "a/x/y" }],
        [{ path: "a.txt" }],
      ]) {
        assert.equal(parseAgentToolUploadLayout(files).ok, false, JSON.stringify(files));
      }
    });
  });

  describe("grouping what the browser picked into items", () => {
    it("makes each loose file and each top-level folder one item, and skips hidden files", () => {
      const { items, skipped } = groupAgentToolUploads([
        { file: 1, path: "bj-kit/scripts/reels/reel_link_av.py" },
        { file: 2, path: "lut.cube" },
        { file: 3, path: "bj-kit/README.md" },
        { file: 4, path: "bj-kit/.DS_Store" },
        { file: 5, path: ".hidden" },
        { file: 6, path: "bj-kit/__MACOSX/x" },
      ]);
      assert.deepEqual(items.map((i) => [i.name, i.isFolder, i.files.map((f) => f.file)]), [
        ["bj-kit", true, [1, 3]],
        ["lut.cube", false, [2]],
      ]);
      assert.equal(skipped, 3);
      assert.equal(isSkippedUploadPath("a/b/c.txt"), false);
    });
  });

  describe("moving the old Library in", () => {
    it("keeps the id, description, workloads, saved-by task and times", () => {
      const createdAt = new Date("2026-01-01T00:00:00Z");
      const row = { id: "L1", name: "joe_voice.pt", description: "Voice", workloads: '["video"]', size: 9, sourceTaskId: "t1", lastAccessedAt: createdAt, lastAccessedBy: "agent", createdAt, updatedAt: createdAt };
      assert.deepEqual(libraryRowToAgentToolFile(row, new Set()), {
        id: "L1", name: "joe_voice.pt", isFolder: false, description: "Voice", workloads: '["video"]', size: 9, fileCount: 1,
        sourceTaskId: "t1", lastAccessedAt: createdAt, lastAccessedBy: "agent", createdAt, updatedAt: createdAt,
      });
    });

    it("renames around a clash with something already in Agent tools", () => {
      const row = { id: "L1", name: "brand.pdf", description: "", workloads: null, size: 1 };
      assert.equal(libraryRowToAgentToolFile(row, new Set(["brand.pdf"])).name, "brand (library).pdf");
      assert.equal(libraryRowToAgentToolFile(row, new Set(["brand.pdf", "brand (library).pdf"])).name, "brand (library 2).pdf");
      assert.equal(libraryRowToAgentToolFile({ ...row, name: "kit" }, new Set(["kit"])).name, "kit (library)");
    });
  });
});
