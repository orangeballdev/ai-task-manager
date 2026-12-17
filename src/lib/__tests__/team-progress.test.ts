import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AWAITING_APPROVAL_STATUS,
  addressFollowUpToMember,
  liveMessageBlocker,
  MAX_STAGE_OUTPUT_CHARS,
  approveStage,
  awaitingApprovalIndex,
  markStageAwaitingApproval,
  planTeamResume,
  requestStageRevision,
  requestStageRestartByName,
  stageNeedsApproval,
  type TeamProgress,
  buildTeamProgressView,
  markStageCompleted,
  markStageEnded,
  markStageRunning,
  markStageRunSettings,
  memberLogPrefix,
  parseTeamProgress,
  serializeTeamProgress,
  startTeamProgress,
} from "../team-progress";

const team = {
  id: "t1",
  name: "Squad",
  members: [
    { id: "a", name: "Planner" },
    { id: "b", name: "Coder" },
    { id: "c", name: "Reviewer" },
  ],
};
const t0 = new Date("2026-01-01T00:00:00Z");
const t1 = new Date("2026-01-01T00:01:00Z");

test("startTeamProgress puts every member in pending", () => {
  const p = startTeamProgress(team, t0);
  assert.equal(p.teamName, "Squad");
  assert.deepEqual(p.stages.map((s) => s.status), ["pending", "pending", "pending"]);
  assert.equal(p.finishedAt, null);
});

test("records the model/effort a stage ran with, survives a round trip and reaches the view", () => {
  let p = markStageRunning(startTeamProgress(team, t0), 0, t0);
  p = markStageRunSettings(p, 0, {
    model: "claude-haiku-5-5", modelSource: "tier", modelTier: "fast", modelReason: "stage tier \"Fast\"",
    effort: "high", requestedEffort: "max", effortSource: "stage", effortReason: "stage override", notes: ["clamped"],
  });
  p = markStageCompleted(p, 0, t1, { output: "done" });
  const parsed = parseTeamProgress(serializeTeamProgress(p))!;
  assert.deepEqual(parsed.stages[0].runSettings, {
    model: "claude-haiku-5-5", modelSource: "tier", modelTier: "fast", modelReason: "stage tier \"Fast\"",
    effort: "high", requestedEffort: "max", effortSource: "stage", effortReason: "stage override", notes: ["clamped"],
  });
  assert.equal(parsed.stages[1].runSettings, undefined);
  const view = buildTeamProgressView(parsed, team.members, "running");
  assert.equal(view.stages[0].runSettings?.model, "claude-haiku-5-5");
  assert.equal(view.stages[1].runSettings, null);
  // Default model/effort are stored as null, not dropped.
  const d = markStageRunSettings(p, 1, { modelSource: "default", modelReason: "inherited", effortSource: "default", effortReason: "provider default", notes: [] });
  assert.deepEqual([d.stages[1].runSettings?.model, d.stages[1].runSettings?.effort], [null, null]);
});

test("stages move running -> completed and the run finishes after the last", () => {
  let p = startTeamProgress(team, t0);
  p = markStageRunning(p, 0, t0);
  assert.equal(p.stages[0].status, "running");
  assert.equal(p.stages[0].startedAt, t0.toISOString());
  p = markStageCompleted(p, 0, t1);
  assert.equal(p.stages[0].status, "completed");
  assert.equal(p.finishedAt, null);
  p = markStageCompleted(markStageRunning(markStageCompleted(markStageRunning(p, 1, t1), 1, t1), 2, t1), 2, t1);
  assert.equal(p.finishedAt, t1.toISOString());
});

test("markStageEnded fails a stage and skips the rest", () => {
  let p = markStageRunning(startTeamProgress(team, t0), 1, t0);
  p = markStageEnded(p, 1, "failed", "boom", t1);
  assert.deepEqual(p.stages.map((s) => s.status), ["pending", "failed", "skipped"]);
  assert.equal(p.stages[1].note, "boom");
  assert.equal(p.finishedAt, t1.toISOString());
});

test("stage tokens are recorded on completed and failed stages and shown in the view", () => {
  let p = markStageRunning(startTeamProgress(team, t0), 0, t0);
  p = markStageCompleted(p, 0, t1, { inputTokens: 10, outputTokens: 200 });
  p = markStageRunning(p, 1, t1);
  p = markStageEnded(p, 1, "failed", "boom", t1, { inputTokens: 5, outputTokens: 50 });
  const v = buildTeamProgressView(p, [], "failed");
  assert.deepEqual(v.stages.map((s) => [s.inputTokens, s.outputTokens]), [[10, 200], [5, 50], [null, null]]);
  assert.deepEqual(buildTeamProgressView(null, team.members, "pending").stages[0].inputTokens, null);
});

test("parseTeamProgress round-trips and tolerates junk", () => {
  const p = markStageRunning(startTeamProgress(team, t0), 0, t0);
  assert.deepEqual(parseTeamProgress(serializeTeamProgress(p)), p);
  assert.equal(parseTeamProgress(null), null);
  assert.equal(parseTeamProgress("not json"), null);
  assert.equal(parseTeamProgress("{}"), null);
  const odd = parseTeamProgress(JSON.stringify({ stages: [{ name: "X", status: "weird" }, { status: "running" }] }));
  assert.equal(odd?.stages.length, 1);
  assert.equal(odd?.stages[0].status, "pending");
});

test("view falls back to the roster before the first run", () => {
  const v = buildTeamProgressView(null, team.members, "pending");
  assert.equal(v.hasRun, false);
  assert.equal(v.total, 3);
  assert.equal(v.currentIndex, null);
  assert.deepEqual(v.stages.map((s) => s.name), ["Planner", "Coder", "Reviewer"]);
});

test("view reports the current stage while the task runs", () => {
  const p = markStageRunning(markStageCompleted(markStageRunning(startTeamProgress(team, t0), 0, t0), 0, t1), 1, t1);
  const v = buildTeamProgressView(p, team.members, "running");
  assert.equal(v.currentIndex, 1);
  assert.equal(v.completed, 1);
  assert.deepEqual(v.stages.map((s) => s.status), ["completed", "running", "pending"]);
});

test("a recorded running stage is paused or interrupted once the task stops", () => {
  const p = markStageRunning(startTeamProgress(team, t0), 0, t0);
  assert.deepEqual(buildTeamProgressView(p, [], "paused").stages.map((s) => s.status), ["paused", "pending", "pending"]);
  const killed = buildTeamProgressView(p, [], "killed");
  assert.equal(killed.currentIndex, null);
  assert.deepEqual(killed.stages.map((s) => s.status), ["interrupted", "skipped", "skipped"]);
});

test("memberLogPrefix", () => {
  assert.equal(memberLogPrefix("Coder"), "[Coder] ");
  assert.equal(memberLogPrefix(null), "");
});

// ---------------------------------------------------------------------------
// Manual approval gates
// ---------------------------------------------------------------------------

const gatedTeam = {
  id: "t2",
  name: "Gated",
  members: [
    { id: "p", name: "Planner", requiresApproval: true },
    { id: "c", name: "Coder" },
    { id: "r", name: "Reviewer" },
  ],
};

function runToGate(): TeamProgress {
  let p = startTeamProgress(gatedTeam, t0);
  p = markStageRunning(p, 0, t0);
  return markStageAwaitingApproval(p, 0, t1, { output: "1. Do X\n2. Do Y", inputTokens: 100, outputTokens: 20 });
}

test("startTeamProgress records which members are approval gates", () => {
  const p = startTeamProgress(gatedTeam, t0);
  assert.deepEqual(p.stages.map((s) => Boolean(s.requiresApproval)), [true, false, false]);
});

test("stageNeedsApproval never gates the last member", () => {
  assert.equal(stageNeedsApproval({ requiresApproval: true }, 0, 3), true);
  assert.equal(stageNeedsApproval({ requiresApproval: true }, 2, 3), false);
  assert.equal(stageNeedsApproval({ requiresApproval: false }, 0, 3), false);
  assert.equal(stageNeedsApproval({}, 0, 3), false);
});

test("a gated stage waits with its output and tokens, and survives a serialize round trip", () => {
  const p = parseTeamProgress(serializeTeamProgress(runToGate()))!;
  assert.equal(awaitingApprovalIndex(p), 0);
  assert.equal(p.stages[0].status, "awaiting_approval");
  assert.equal(p.stages[0].output, "1. Do X\n2. Do Y");
  assert.equal(p.stages[0].inputTokens, 100);
  assert.equal(p.finishedAt, null);
});

test("long stage output is truncated when stored", () => {
  let p = startTeamProgress(gatedTeam, t0);
  p = markStageAwaitingApproval(p, 0, t1, { output: "x".repeat(MAX_STAGE_OUTPUT_CHARS + 50) });
  assert.ok(p.stages[0].output!.length < MAX_STAGE_OUTPUT_CHARS + 50);
  assert.match(p.stages[0].output!, /truncated/);
});

test("the tracker shows the waiting stage only while the task is awaiting approval", () => {
  const p = runToGate();
  const waiting = buildTeamProgressView(p, [], AWAITING_APPROVAL_STATUS);
  assert.equal(waiting.awaitingIndex, 0);
  assert.equal(waiting.stages[0].status, "awaiting_approval");
  assert.equal(waiting.stages[0].output, "1. Do X\n2. Do Y");
  // Later stages are still to come, not skipped.
  assert.equal(waiting.stages[1].status, "pending");

  const killed = buildTeamProgressView(p, [], "killed");
  assert.equal(killed.awaitingIndex, null);
  assert.equal(killed.stages[0].status, "stopped");
  assert.equal(killed.stages[1].status, "skipped");
});

test("approveStage completes the gate with the approver's notes", () => {
  const decided = approveStage(runToGate(), t1, "  Use Postgres  ")!;
  assert.equal(decided.index, 0);
  const s = decided.progress.stages[0];
  assert.equal(s.status, "completed");
  assert.equal(s.approval, "approved");
  assert.equal(s.approvalNote, "Use Postgres");
  assert.equal(s.output, "1. Do X\n2. Do Y");
  assert.equal(approveStage(decided.progress, t1), null, "nothing left to approve");
});

test("requestStageRevision sends the stage back with feedback, and needs feedback", () => {
  assert.equal(requestStageRevision(runToGate(), "   "), null);
  const decided = requestStageRevision(runToGate(), "Split step 2")!;
  const s = decided.progress.stages[0];
  assert.equal(s.status, "pending");
  assert.equal(s.revisionFeedback, "Split step 2");
  assert.equal(s.output, "1. Do X\n2. Do Y");
});

test("planTeamResume continues after an approved gate, carrying its output, notes and tokens", () => {
  const approved = approveStage(runToGate(), t1, "Use Postgres")!.progress;
  const plan = planTeamResume(approved, gatedTeam.members, t1)!;
  assert.equal(plan.startIndex, 1);
  assert.equal(plan.previousOutput, "1. Do X\n2. Do Y");
  assert.equal(plan.previousApproved, true);
  assert.equal(plan.approvalNote, "Use Postgres");
  assert.equal(plan.revision, null);
  assert.equal(plan.freshStage, true);
  assert.equal(plan.inputTokens, 100);
  assert.equal(plan.outputTokens, 20);
  assert.deepEqual(plan.progress.stages.map((s) => s.status), ["completed", "pending", "pending"]);
});

test("planTeamResume re-runs a stage sent back for revision", () => {
  const revised = requestStageRevision(runToGate(), "Split step 2")!.progress;
  const plan = planTeamResume(revised, gatedTeam.members, t1)!;
  assert.equal(plan.startIndex, 0);
  assert.deepEqual(plan.revision, { feedback: "Split step 2", previousOutput: "1. Do X\n2. Do Y" });
  assert.equal(plan.inputTokens, 0);
  assert.equal(plan.progress.stages[0].status, "pending");
  assert.equal(plan.progress.stages[0].revisionFeedback, undefined);
});

test("planTeamResume treats a stage interrupted after an approval as a resume, not a fresh start", () => {
  let p = approveStage(runToGate(), t1)!.progress;
  p = markStageRunning(p, 1, t1); // then a rate limit parked the task
  const plan = planTeamResume(p, gatedTeam.members, t1)!;
  assert.equal(plan.startIndex, 1);
  assert.equal(plan.freshStage, false);
});

test("planTeamResume starts over without a decision, or when the roster changed", () => {
  assert.equal(planTeamResume(null, gatedTeam.members, t1), null);
  assert.equal(planTeamResume(runToGate(), gatedTeam.members, t1), null, "still waiting — no decision yet");
  const approved = approveStage(runToGate(), t1)!.progress;
  const reordered = [gatedTeam.members[1], gatedTeam.members[0], gatedTeam.members[2]];
  assert.equal(planTeamResume(approved, reordered, t1), null);
});

test("planTeamResume picks up roster changes after the approved stage", () => {
  const approved = approveStage(runToGate(), t1)!.progress;
  const plan = planTeamResume(approved, [gatedTeam.members[0], { id: "x", name: "Tester" }], t1)!;
  assert.deepEqual(plan.progress.stages.map((s) => s.name), ["Planner", "Tester"]);
});

test("requestStageRestartByName sends the pipeline back to the producing stage", () => {
  let p = startTeamProgress(team, t0);
  for (let i = 0; i < 3; i++) p = markStageCompleted(markStageRunning(p, i, t0), i, t1, { output: `out ${i}` });
  const r = requestStageRestartByName(p, "coder", "Tighten the intro");
  assert.ok(r);
  assert.equal(r.index, 1);
  assert.equal(r.progress.stages[1].status, "pending");
  const plan = planTeamResume(r.progress, team.members, t1);
  assert.equal(plan?.startIndex, 1);
  assert.equal(plan?.revision?.feedback, "Tighten the intro");
  assert.equal(requestStageRestartByName(p, "Nobody", "x"), null);
  assert.equal(requestStageRestartByName(p, "Coder", "  "), null);
});

test("files a stage wrote are stored on approval, survive a round-trip and reach the view", () => {
  const team = { id: "t", name: "T", members: [{ id: "a", name: "Writer", requiresApproval: true }, { id: "b", name: "Publisher" }] };
  let p = startTeamProgress(team, new Date("2026-01-01T00:00:00Z"));
  p = markStageRunning(p, 0, new Date("2026-01-01T00:00:00Z"));
  p = markStageAwaitingApproval(p, 0, new Date("2026-01-01T00:05:00Z"), {
    output: "done",
    files: [{ path: "output/draft.md", size: 12, modifiedAt: "2026-01-01T00:04:00.000Z" }],
    filesOmitted: 3,
  });
  const parsed = parseTeamProgress(serializeTeamProgress(p));
  assert.deepEqual(parsed?.stages[0].files, [{ path: "output/draft.md", size: 12, modifiedAt: "2026-01-01T00:04:00.000Z" }]);
  assert.equal(parsed?.stages[0].filesOmitted, 3);
  const view = buildTeamProgressView(parsed, [], AWAITING_APPROVAL_STATUS);
  assert.equal(view.awaitingIndex, 0);
  assert.equal(view.stages[0].files?.[0].path, "output/draft.md");
  assert.equal(view.stages[0].filesOmitted, 3);
  assert.equal(view.stages[1].files, null);
});

// ── Follow-ups addressed to one member ──────────────────────────────────────

function finishedRun(): TeamProgress {
  let p = startTeamProgress(team, t0);
  ["plan", "code", "review"].forEach((out, i) => {
    p = markStageRunning(p, i, t0);
    p = markStageCompleted(p, i, t1, { output: out, inputTokens: 10 * (i + 1), outputTokens: i + 1 });
  });
  return p;
}

test("addressFollowUpToMember picks up at the chosen member, keeping earlier stages", () => {
  const r = addressFollowUpToMember(finishedRun(), team.members, "b", "  also handle the empty list  ");
  assert.ok(r.ok);
  assert.equal(r.index, 1);
  const stages = r.progress!.stages;
  assert.deepEqual(stages.map((s) => s.status), ["completed", "pending", "pending"]);
  assert.equal(stages[1].followUp, "also handle the empty list");
  assert.equal(stages[1].output, "code");
  assert.equal(stages[2].output, undefined);
  assert.equal(r.progress!.finishedAt, null);

  const plan = planTeamResume(r.progress, team.members, t1)!;
  assert.equal(plan.startIndex, 1);
  assert.equal(plan.previousOutput, "plan");
  assert.deepEqual(plan.followUp, { message: "also handle the empty list", previousOutput: "code" });
  assert.equal(plan.revision, null);
  assert.equal(plan.freshStage, true);
  assert.equal(plan.inputTokens, 10);
});

test("addressFollowUpToMember to the last member runs only that member", () => {
  const r = addressFollowUpToMember(finishedRun(), team.members, "c", "re-check");
  assert.ok(r.ok);
  const plan = planTeamResume(r.progress, team.members, t1)!;
  assert.equal(plan.startIndex, 2);
  assert.equal(plan.previousOutput, "code");
});

test("addressFollowUpToMember to the first member needs no recorded run", () => {
  const r = addressFollowUpToMember(null, team.members, "a", "start over");
  assert.deepEqual(r, { ok: true, index: 0, progress: null });
  const later = addressFollowUpToMember(null, team.members, "b", "x");
  assert.equal(later.ok, false);
});

test("addressFollowUpToMember refuses to skip a stage that didn't finish, or a changed roster", () => {
  let p = startTeamProgress(team, t0);
  p = markStageRunning(p, 0, t0);
  p = markStageCompleted(p, 0, t1, { output: "plan" });
  p = markStageRunning(p, 1, t1);
  p = markStageEnded(p, 1, "failed", "boom", t1);
  const skip = addressFollowUpToMember(p, team.members, "c", "x");
  assert.equal(skip.ok, false);
  assert.match((skip as { reason: string }).reason, /"Coder" didn't finish/);
  // The failed member itself can be addressed.
  assert.equal(addressFollowUpToMember(p, team.members, "b", "x").ok, true);

  const reordered = [team.members[1], team.members[0], team.members[2]];
  const changed = addressFollowUpToMember(finishedRun(), reordered, "c", "x");
  assert.equal(changed.ok, false);
  assert.match((changed as { reason: string }).reason, /members changed/);

  assert.equal(addressFollowUpToMember(finishedRun(), team.members, "zzz", "x").ok, false);
  assert.equal(addressFollowUpToMember(finishedRun(), team.members, "b", "   ").ok, false);
});

test("a follow-up stage interrupted by a rate limit resumes at that stage", () => {
  const r = addressFollowUpToMember(finishedRun(), team.members, "b", "fix it");
  assert.ok(r.ok);
  const running = markStageRunning(r.progress!, 1, t1);
  const plan = planTeamResume(running, team.members, t1)!;
  assert.equal(plan.startIndex, 1);
  assert.equal(plan.freshStage, false);
  assert.equal(plan.followUp?.message, "fix it");
});

test("a revision request clears a stale follow-up on the stage", () => {
  const r = addressFollowUpToMember(finishedRun(), team.members, "b", "old ask");
  assert.ok(r.ok);
  let p = markStageRunning(r.progress!, 1, t1);
  p = markStageCompleted(p, 1, t1, { output: "code v2" });
  const restarted = requestStageRestartByName(p, "Coder", "new ask")!;
  const plan = planTeamResume(restarted.progress, team.members, t1)!;
  assert.equal(plan.followUp, null);
  assert.equal(plan.revision?.feedback, "new ask");
});

test("liveMessageBlocker allows the running and later members, not finished ones", () => {
  let p = startTeamProgress(team, t0);
  p = markStageRunning(p, 0, t0);
  p = markStageCompleted(p, 0, t1, { output: "plan" });
  p = markStageRunning(p, 1, t1);
  assert.match(liveMessageBlocker(p, team.members, "a")!, /already finished/);
  assert.equal(liveMessageBlocker(p, team.members, "b"), null);
  assert.equal(liveMessageBlocker(p, team.members, "c"), null);
  assert.equal(liveMessageBlocker(null, team.members, "c"), null);
  assert.ok(liveMessageBlocker(p, team.members, "zzz"));
});
