import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseOutputManifest, readStoredManifest } from "../output-manifest";
import { applyFileReviews, fileChangesContext, parseFileReviews, resumeStageForChanges } from "../file-review";
import { planTeamResume, requestStageRestartByName, startTeamProgress, markStageCompleted } from "../team-progress";

describe("output manifest", () => {
  it("parses deliverables leniently", () => {
    const r = parseOutputManifest(JSON.stringify({ deliverables: [
      { file: "output/final.mp4", type: "edit", durationSeconds: 12.5, producedBy: "Finisher" },
      { file: "subs.srt", type: "weird" },
      { file: "../etc/passwd" },
      { file: "missing.mov", type: "edit" },
      { file: "final.mp4", type: "edit" },
    ] }), ["final.mp4", "subs.srt"]);
    assert.ok(r.ok);
    assert.deepEqual(r.manifest.deliverables.map((d) => [d.file, d.type]), [["final.mp4", "edit"], ["subs.srt", "other"]]);
    assert.equal(r.warnings.length, 2);
    assert.equal(parseOutputManifest("{").ok, false);
    assert.equal(parseOutputManifest("{}").ok, false);
    assert.equal(readStoredManifest(null), null);
    assert.equal(readStoredManifest('[{"file":"a.mp4","type":"edit"}]')?.deliverables.length, 1);
  });
});

describe("per-file review", () => {
  const manifest = { deliverables: [
    { file: "final.mp4", type: "edit" as const, producedBy: "Finisher" },
    { file: "timeline.xml", type: "timeline" as const, producedBy: "Editor" },
  ] };
  const now = new Date("2026-11-29T00:00:00Z");
  it("approves files and detects all-approved", () => {
    const a = applyFileReviews({}, manifest, [{ file: "final.mp4", decision: "approved" }], now);
    assert.ok(a.ok && !a.allApproved);
    const b = applyFileReviews(a.ok ? a.state : {}, manifest, [{ file: "timeline.xml", decision: "approved" }], now);
    assert.ok(b.ok && b.allApproved && b.changes.length === 0);
    assert.deepEqual(Object.keys(parseFileReviews(JSON.stringify(b.ok ? b.state : {}))).sort(), ["final.mp4", "timeline.xml"]);
  });
  it("requires a comment for changes and validates files", () => {
    assert.equal((applyFileReviews({}, manifest, [{ file: "final.mp4", decision: "changes_requested" }], now) as { field: string }).field, "files[0].comment");
    assert.equal((applyFileReviews({}, manifest, [{ file: "x", decision: "approved" }], now) as { field: string }).field, "files[0].file");
    assert.equal(applyFileReviews({}, null, [{ file: "x", decision: "approved" }], now).ok, false);
    const r = applyFileReviews({}, manifest, [{ file: "final.mp4", decision: "changes_requested", comment: "Tighter" }, { file: "timeline.xml", decision: "changes_requested", comment: "Add B-roll" }], now);
    assert.ok(r.ok && r.changes.length === 2 && !r.allApproved);
    assert.match(fileChangesContext(r.ok ? r.changes : []), /### final.mp4\nTighter/);
    assert.equal(resumeStageForChanges(r.ok ? r.changes : [], [{ name: "Editor" }, { name: "Finisher" }]), "Editor");
    assert.equal(resumeStageForChanges([{ producedBy: null }], [{ name: "Editor" }]), null);
    assert.deepEqual(parseFileReviews("bad"), {});
  });
  it("resumes a team at the producing stage", () => {
    const members = [{ id: "a", name: "Logger" }, { id: "b", name: "Editor" }, { id: "c", name: "Finisher" }];
    let p = startTeamProgress({ id: "t", name: "T", members }, now);
    for (let i = 0; i < 3; i++) p = markStageCompleted(p, i, now, { output: `out${i}` });
    const restarted = requestStageRestartByName(p, "editor", "Add B-roll");
    const plan = restarted ? planTeamResume(restarted.progress, members, now) : null;
    assert.equal(plan?.startIndex, 1);
    assert.equal(plan?.revision?.feedback, "Add B-roll");
    assert.equal(plan?.revision?.previousOutput, "out1");
    assert.equal(plan?.previousOutput, "out0");
    assert.equal(requestStageRestartByName(p, "Nobody", "x"), null);
    assert.equal(planTeamResume(p, members, now), null);
  });
});
