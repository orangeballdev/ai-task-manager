import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  addApprovedPackages,
  buildToolRequestPromptSection,
  buildToolRequestResumeSection,
  checkFileRequest,
  checkNpmSpec,
  checkPipSpec,
  packageId,
  packageViews,
  parseDesiredPackages,
  parseToolRequestState,
  parseToolRequests,
  toolRequestProgress,
  carriedFailedAttempts,
  MAX_TOOL_REQUEST_FAILURES,
  type ToolRequestState,
} from "../agent-packages";

const catalog = [{ id: "tts", label: "Voiceover" }, { id: "whisper", label: "Speech-to-text" }];

describe("agent packages", () => {
  it("accepts plain pip specs and rejects URLs, paths and flags", () => {
    assert.deepEqual(checkPipSpec("kokoro-onnx==0.6.1"), { ok: true, value: { spec: "kokoro-onnx==0.6.1", name: "kokoro-onnx" } });
    assert.deepEqual(checkPipSpec("Soundfile"), { ok: true, value: { spec: "Soundfile", name: "soundfile" } });
    assert.equal(checkPipSpec("torch[cpu]>=2.0,<3").ok, true);
    for (const bad of ["--index-url=http://x", "https://evil/x.whl", "./local", "git+https://x/y", "a;rm -rf /", ""]) {
      assert.equal(checkPipSpec(bad).ok, false, bad);
    }
  });

  it("accepts npm names with versions and rejects other sources", () => {
    assert.deepEqual(checkNpmSpec("@scope/pkg@1.2.3"), { ok: true, value: { spec: "@scope/pkg@1.2.3", name: "@scope/pkg" } });
    assert.equal(checkNpmSpec("sharp").ok, true);
    for (const bad of ["github:user/repo", "file:../x", "https://x/y.tgz", "--global", "a b"]) {
      assert.equal(checkNpmSpec(bad).ok, false, bad);
    }
  });

  it("only downloads files over https into a plain file name", () => {
    assert.deepEqual(checkFileRequest("https://example.com/models/m.onnx", undefined), { ok: true, value: { spec: "https://example.com/models/m.onnx", name: "m.onnx" } });
    assert.equal(checkFileRequest("http://example.com/m.onnx", undefined).ok, false);
    assert.equal(checkFileRequest("https://u:p@example.com/m.onnx", undefined).ok, false);
    assert.equal(checkFileRequest("https://example.com/m.onnx", "../../etc/passwd").ok, false);
    assert.equal(checkFileRequest("https://example.com/", undefined).ok, false);
  });

  it("parses a request file, reporting bad entries and dropping duplicates", () => {
    const { items, errors } = parseToolRequests(JSON.stringify([
      { component: "tts", reason: "Need a new narrator" },
      { pip: "numpy==2.1.0" },
      { pip: "numpy" },
      { npm: "sharp@0.33.5" },
      { file: "https://example.com/v.bin", name: "voices.bin" },
      { component: "nope" },
      { apt: "ffmpeg" },
      "x",
    ]), catalog);
    assert.deepEqual(items.map((i) => i.kind), ["component", "pip", "npm", "file"]);
    assert.equal(items[0].kind === "component" && items[0].label, "Voiceover");
    assert.equal(items[0].reason, "Need a new narrator");
    assert.equal(errors.length, 3);
    assert.match(errors.join("\n"), /no download called 'nope'/);
    assert.deepEqual(parseToolRequests("{", catalog).items, []);
    assert.deepEqual(parseToolRequests(JSON.stringify({ requests: [{ component: "whisper" }] }), catalog).items.length, 1);
  });

  it("adds approved packages to the desired state, skipping components", () => {
    const { items } = parseToolRequests(JSON.stringify([{ component: "tts" }, { pip: "numpy==2.1.0", reason: "maths" }]), catalog);
    const desired = addApprovedPackages({}, items, "task1", new Date("2026-01-01T00:00:00Z"));
    assert.deepEqual(Object.keys(desired), [packageId("pip", "numpy")]);
    assert.equal(desired["pip-numpy"].taskId, "task1");
    assert.deepEqual(parseDesiredPackages(JSON.stringify(desired)), desired);
    assert.deepEqual(parseDesiredPackages("not json"), {});
  });

  it("is installed only when every item is, and failed once nothing is still downloading", () => {
    const { items } = parseToolRequests(JSON.stringify([{ component: "tts" }, { pip: "numpy" }]), catalog);
    assert.deepEqual(toolRequestProgress(items, () => ({ state: "installed" })), { state: "installed" });
    assert.deepEqual(toolRequestProgress(items, (i) => (i.kind === "pip" ? { state: "waiting" } : { state: "installed" })), { state: "waiting" });
    // One failed, the other still downloading: wait, so the agent hears about both at once.
    assert.deepEqual(toolRequestProgress(items, (i) => (i.kind === "pip" ? { state: "failed", error: "no wheel" } : { state: "waiting" })), { state: "waiting" });
    const failed = toolRequestProgress(items, (i) => (i.kind === "pip" ? { state: "failed", error: "no wheel" } : { state: "installed" }));
    assert.deepEqual(failed, { state: "failed", error: "Python package numpy: no wheel", failedItems: [1] });
  });

  it("hands a failed download back to the agent to fix, replace or do without", () => {
    const { items } = parseToolRequests(JSON.stringify([
      { file: "https://dl.example.com/demucs/955717e8-8726ae21.th", name: "955717e8-8726ae21.th", reason: "separate vocals" },
      { pip: "numpy==2.1.0" },
    ]), catalog);
    const state: ToolRequestState = {
      items, status: "failed", requestedAt: "x", failedItems: [0], failedAttempts: 1,
      error: "File 955717e8-8726ae21.th: HTTP 403 from dl.example.com",
    };
    const section = buildToolRequestResumeSection(state, "/data/files");
    assert.match(section, /couldn't be installed/);
    assert.match(section, /https:\/\/dl\.example\.com\/demucs\/955717e8-8726ae21\.th/);
    assert.match(section, /HTTP 403/);
    assert.match(section, /did install[\s\S]*numpy==2\.1\.0/);
    assert.match(section, /Check your request for a mistake/);
    assert.match(section, /Ask for an alternative/);
    assert.match(section, /Carry on without it/);
    const last = buildToolRequestResumeSection({ ...state, failedAttempts: MAX_TOOL_REQUEST_FAILURES }, "/data/files");
    assert.match(last, /don't ask again/);
    assert.doesNotMatch(last, /Ask for an alternative/);
  });

  it("keeps counting failed requests only while the agent is retrying one", () => {
    const base: ToolRequestState = { items: [], status: "failed", requestedAt: "x", failedAttempts: 2 };
    assert.equal(carriedFailedAttempts(base), 2);
    assert.equal(carriedFailedAttempts({ ...base, failedAttempts: undefined }), 1);
    assert.equal(carriedFailedAttempts({ ...base, status: "installed" }), 0);
    assert.equal(carriedFailedAttempts({ ...base, status: "denied" }), 0);
    assert.equal(carriedFailedAttempts(null), 0);
  });

  it("tells agents to check names and links before asking", () => {
    assert.match(buildToolRequestPromptSection("/w", []), /Check every name, version and URL before you ask/);
  });

  it("round-trips the task's request state and rejects junk", () => {
    const state: ToolRequestState = { items: [], status: "pending", requestedAt: "2026-01-01T00:00:00Z" };
    assert.deepEqual(parseToolRequestState(JSON.stringify(state)), state);
    assert.equal(parseToolRequestState(JSON.stringify({ ...state, status: "bogus" })), null);
    assert.equal(parseToolRequestState(null), null);
  });

  it("tells the agent how to ask, and what was decided", () => {
    const section = buildToolRequestPromptSection("/workspaces/t1", [{ id: "tts", label: "Voiceover", purpose: "Reading aloud" }]);
    assert.match(section, /\/workspaces\/t1\/\.tool-requests\.json/);
    assert.match(section, /`tts` — \*\*Voiceover\*\*/);
    assert.match(section, /don't settle for a workaround/);
    const { items } = parseToolRequests(JSON.stringify([{ component: "tts" }, { file: "https://x.dev/m.onnx" }]), catalog);
    const approved = buildToolRequestResumeSection({ items, status: "installed", requestedAt: "x", note: "Use a UK voice" }, "/data/tools/agent-packages/files");
    assert.match(approved, /was approved/);
    assert.match(approved, /Voiceover/);
    assert.match(approved, /\/data\/tools\/agent-packages\/files/);
    assert.match(approved, /Use a UK voice/);
    assert.match(buildToolRequestResumeSection({ items, status: "denied", requestedAt: "x" }, "/d"), /declined/);
    assert.equal(buildToolRequestResumeSection({ items, status: "pending", requestedAt: "x" }, "/d"), "");
  });

  it("views packages across workers, including ones being removed", () => {
    const desired = parseDesiredPackages(JSON.stringify({
      "pip-numpy": { kind: "pip", spec: "numpy==2.1.0", name: "numpy", requestedAt: "r1" },
      "npm-sharp": { kind: "npm", spec: "sharp", name: "sharp", requestedAt: "r2" },
      "file-m.onnx": { kind: "file", spec: "https://x/m.onnx", name: "m.onnx", requestedAt: "r3" },
    }));
    const views = packageViews(desired, [{
      "pkg:pip-numpy": { state: "installed", version: "numpy==2.1.0", sizeBytes: 100 },
      "pkg:npm-sharp": { state: "failed", error: "boom", requestedAt: "r2" },
      "pkg:pip-old": { state: "installed", version: "old==1" },
      ffmpeg: { state: "installed" },
    }]);
    const byId = Object.fromEntries(views.map((v) => [v.id, v]));
    assert.equal(byId["pip-numpy"].status, "installed");
    assert.equal(byId["pip-numpy"].sizeBytes, 100);
    assert.equal(byId["npm-sharp"].status, "failed");
    assert.equal(byId["file-m.onnx"].status, "queued");
    assert.equal(byId["pip-old"].status, "removing");
    assert.equal(byId.ffmpeg, undefined);
  });
});
