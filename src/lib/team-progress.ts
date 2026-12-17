/**
 * Team pipeline progress (`Task.teamProgress`).
 *
 * The worker's runTeamPipeline() records each stage's state here as the pipeline
 * moves through the team, and the task detail page renders it as a tracker
 * (who has finished, who is working now, who is still to come). Everything in
 * this module is pure so it can be unit-tested; the worker does the DB writes.
 */

import { parseStageFiles, type StageFile } from "./stage-files";

/**
 * The model and effort a stage actually ran with, and why (see src/lib/stage-run-settings.ts).
 * Recorded when the stage starts; absent on stages from before this was tracked.
 */
export interface StageRunInfo {
  /** null = the provider's own default model. */
  model: string | null;
  /** task | tier | tier-fallback | smart | default */
  modelSource: string;
  modelTier?: string | null;
  modelReason: string;
  /** null = the provider's own default effort. */
  effort: string | null;
  /** The level asked for, when the provider needed a different one. */
  requestedEffort?: string | null;
  /** stage | stage-smart | smart | inherited | default */
  effortSource: string;
  effortReason: string;
  notes: string[];
}

export type TeamStageStatus = "pending" | "running" | "completed" | "awaiting_approval" | "failed" | "stopped" | "skipped";

/** What the UI shows. Adds states that only make sense next to the task's own status. */
export type TeamStageDisplayStatus = TeamStageStatus | "paused" | "interrupted";

export interface TeamStageProgress {
  memberId: string;
  name: string;
  status: TeamStageStatus;
  startedAt: string | null;
  finishedAt: string | null;
  /** Failure reason (failed) or why the pipeline stopped here (stopped). */
  note: string | null;
  /** The member is a manual approval gate (TeamMember.requiresApproval). */
  requiresApproval?: boolean;
  /**
   * What the stage produced (truncated), kept so the pipeline can pick up after it in a
   * later run — after an approval, the next stage is fed this instead of re-running it.
   */
  output?: string | null;
  /** Tokens the stage used, so a pipeline resumed after an approval still reports its total. */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** The stage's cost at API prices, priced per request by the provider (null = unpriced model). */
  costUsd?: number | null;
  /** Set once a human approved this stage's output. */
  approval?: "approved" | null;
  approvedAt?: string | null;
  /** Optional notes the approver added — handed to the next stage. */
  approvalNote?: string | null;
  /**
   * A human asked for this stage to be redone with this feedback. The stage is back to
   * `pending`, `output` still holds the attempt being revised.
   */
  revisionFeedback?: string | null;
  /**
   * The user sent a follow-up addressed to this member. The stage is back to `pending`,
   * the pipeline picks up here (earlier stages are kept), and `output` still holds what
   * the stage produced last time.
   */
  followUp?: string | null;
  /**
   * Workspace files the stage wrote or changed (paths relative to the workspace root),
   * recorded when it stops for approval so the reviewer can open them first.
   */
  files?: StageFile[];
  /** How many more changed files there were beyond `files`. */
  filesOmitted?: number;
  /** Model/effort the stage ran with, and why. */
  runSettings?: StageRunInfo;
}

export interface TeamProgress {
  teamId: string;
  teamName: string;
  startedAt: string;
  finishedAt: string | null;
  stages: TeamStageProgress[];
}

export interface TeamRosterMember {
  id: string;
  name: string;
  requiresApproval?: boolean;
}

/** Task status while a team pipeline waits for a human to approve a stage. */
export const AWAITING_APPROVAL_STATUS = "awaiting_approval";

/** Cap on stored stage output / notes, so the progress JSON stays small. */
export const MAX_STAGE_OUTPUT_CHARS = 8000;
const MAX_NOTE_CHARS = 4000;

const STATUSES: readonly TeamStageStatus[] = ["pending", "running", "completed", "awaiting_approval", "failed", "stopped", "skipped"];

export function startTeamProgress(team: { id: string; name: string; members: TeamRosterMember[] }, now: Date): TeamProgress {
  return {
    teamId: team.id,
    teamName: team.name,
    startedAt: now.toISOString(),
    finishedAt: null,
    stages: team.members.map((m) => ({
      memberId: m.id,
      name: m.name,
      status: "pending",
      startedAt: null,
      finishedAt: null,
      note: null,
      ...(m.requiresApproval ? { requiresApproval: true } : {}),
    })),
  };
}

function withStage(p: TeamProgress, index: number, patch: Partial<TeamStageProgress>): TeamProgress {
  return { ...p, stages: p.stages.map((s, i) => (i === index ? { ...s, ...patch } : s)) };
}

export function markStageRunning(p: TeamProgress, index: number, now: Date): TeamProgress {
  return withStage(p, index, { status: "running", startedAt: now.toISOString(), finishedAt: null, note: null });
}

/** Record the model/effort a stage is running with (any object of StageRunInfo's shape). */
export function markStageRunSettings(
  p: TeamProgress,
  index: number,
  s: { model?: string | null; modelSource: string; modelTier?: string | null; modelReason: string; effort?: string | null; requestedEffort?: string | null; effortSource: string; effortReason: string; notes: string[] },
): TeamProgress {
  const info: StageRunInfo = {
    model: s.model ?? null,
    modelSource: s.modelSource,
    ...(s.modelTier && { modelTier: s.modelTier }),
    modelReason: s.modelReason,
    effort: s.effort ?? null,
    ...(s.requestedEffort && { requestedEffort: s.requestedEffort }),
    effortSource: s.effortSource,
    effortReason: s.effortReason,
    notes: [...s.notes],
  };
  return withStage(p, index, { runSettings: info });
}

function parseRunSettings(v: unknown): StageRunInfo | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === "string" ? x : null);
  if (!str(o.modelSource) || !str(o.effortSource)) return undefined;
  return {
    model: str(o.model),
    modelSource: str(o.modelSource)!,
    ...(str(o.modelTier) && { modelTier: str(o.modelTier) }),
    modelReason: str(o.modelReason) ?? "",
    effort: str(o.effort),
    ...(str(o.requestedEffort) && { requestedEffort: str(o.requestedEffort) }),
    effortSource: str(o.effortSource)!,
    effortReason: str(o.effortReason) ?? "",
    notes: Array.isArray(o.notes) ? o.notes.filter((n): n is string => typeof n === "string") : [],
  };
}

export interface StageResultDetails {
  output?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number | null;
  files?: StageFile[];
  filesOmitted?: number;
}

function resultPatch(details: StageResultDetails | undefined): Partial<TeamStageProgress> {
  if (!details) return {};
  return {
    ...(details.output !== undefined && { output: truncate(details.output, MAX_STAGE_OUTPUT_CHARS) }),
    ...(details.inputTokens !== undefined && { inputTokens: details.inputTokens }),
    ...(details.outputTokens !== undefined && { outputTokens: details.outputTokens }),
    ...(details.cacheReadTokens !== undefined && { cacheReadTokens: details.cacheReadTokens }),
    ...(details.cacheCreationTokens !== undefined && { cacheCreationTokens: details.cacheCreationTokens }),
    ...(details.costUsd !== undefined && { costUsd: details.costUsd }),
    ...(details.files !== undefined && { files: details.files, filesOmitted: details.filesOmitted ?? 0 }),
  };
}

function truncate(text: string | null, max: number): string | null {
  if (text == null) return null;
  return text.length > max ? `${text.slice(0, max)}\n\n*(truncated)*` : text;
}

export function markStageCompleted(p: TeamProgress, index: number, now: Date, details?: StageResultDetails): TeamProgress {
  const next = withStage(p, index, { status: "completed", finishedAt: now.toISOString(), ...resultPatch(details) });
  return index === p.stages.length - 1 ? { ...next, finishedAt: now.toISOString() } : next;
}

/**
 * The stage finished, but it's a manual approval gate: the pipeline stops here and the
 * task waits until a human approves (approveStage) or asks for a revision
 * (requestStageRevision). Only meaningful for a stage that isn't the last one.
 */
export function markStageAwaitingApproval(p: TeamProgress, index: number, now: Date, details?: StageResultDetails): TeamProgress {
  return withStage(p, index, {
    status: "awaiting_approval",
    finishedAt: now.toISOString(),
    requiresApproval: true,
    approval: null,
    approvalNote: null,
    revisionFeedback: null,
    followUp: null,
    ...resultPatch(details),
  });
}

/** Should the pipeline stop for approval after stage `index` of `total`? Never after the last one. */
export function stageNeedsApproval(member: { requiresApproval?: boolean | null }, index: number, total: number): boolean {
  return Boolean(member.requiresApproval) && index < total - 1;
}

/** Index of the stage waiting for approval, or -1. */
export function awaitingApprovalIndex(p: TeamProgress | null): number {
  return p ? p.stages.findIndex((s) => s.status === "awaiting_approval") : -1;
}

/**
 * A human approved the waiting stage: it becomes `completed` (approved), and the next
 * run of the task picks up at the stage after it (see planTeamResume). Returns null
 * when no stage is waiting.
 */
export function approveStage(
  p: TeamProgress,
  now: Date,
  note?: string | null,
): { progress: TeamProgress; index: number } | null {
  const index = awaitingApprovalIndex(p);
  if (index < 0) return null;
  const trimmed = note?.trim() || null;
  return {
    index,
    progress: withStage(p, index, {
      status: "completed",
      approval: "approved",
      approvedAt: now.toISOString(),
      approvalNote: truncate(trimmed, MAX_NOTE_CHARS),
      note: trimmed ? `Approved — ${trimmed}`.slice(0, 500) : "Approved",
    }),
  };
}

/**
 * A human wants the waiting stage redone: it goes back to `pending` carrying the
 * feedback (and its previous output), and the next run re-runs that stage first.
 * Returns null when no stage is waiting or the feedback is empty.
 */
export function requestStageRevision(
  p: TeamProgress,
  feedback: string,
): { progress: TeamProgress; index: number } | null {
  const index = awaitingApprovalIndex(p);
  const trimmed = feedback.trim();
  if (index < 0 || !trimmed) return null;
  return {
    index,
    progress: withStage(p, index, {
      status: "pending",
      startedAt: null,
      finishedAt: null,
      approval: null,
      approvalNote: null,
      revisionFeedback: truncate(trimmed, MAX_NOTE_CHARS),
      followUp: null,
      note: `Changes requested — ${trimmed}`.slice(0, 500),
    }),
  };
}

export interface TeamResumePlan {
  /** First stage to run in this run. */
  startIndex: number;
  /** Progress to continue from: stages before `startIndex` kept, the rest reset to pending. */
  progress: TeamProgress;
  /** Output of the stage before `startIndex`, to carry forward. */
  previousOutput: string;
  /** The stage before `startIndex` was approved by a human. */
  previousApproved: boolean;
  /** Approver's notes on the stage before `startIndex`, if any. */
  approvalNote: string | null;
  /** Set when `startIndex` is being redone at a human's request. */
  revision: { feedback: string; previousOutput: string } | null;
  /** Set when the user addressed a follow-up to the member at `startIndex`. */
  followUp: { message: string; previousOutput: string } | null;
  /** True when the stage at `startIndex` never started (vs. one interrupted mid-run). */
  freshStage: boolean;
  /** Tokens already spent by the stages before `startIndex`. */
  inputTokens: number;
  outputTokens: number;
}

/**
 * Sends the pipeline back to a named stage with feedback — used when a reviewer requests
 * changes on a deliverable whose output manifest records the member that produced it
 * (src/lib/file-review.ts). Marks that stage pending with `revisionFeedback`, which is
 * exactly what planTeamResume() resumes from on the next run. Null when no completed
 * stage has that name (the caller then re-runs the whole pipeline with the feedback).
 */
export function requestStageRestartByName(p: TeamProgress, memberName: string, feedback: string): { progress: TeamProgress; index: number } | null {
  const wanted = memberName.trim().toLowerCase();
  const index = p.stages.findIndex((s) => s.name.trim().toLowerCase() === wanted);
  const trimmed = feedback.trim();
  if (index < 0 || !trimmed || p.stages[index].status !== "completed") return null;
  return {
    index,
    progress: withStage(p, index, {
      status: "pending",
      startedAt: null,
      finishedAt: null,
      approval: null,
      approvalNote: null,
      revisionFeedback: truncate(trimmed, MAX_NOTE_CHARS),
      followUp: null,
      note: `Changes requested on deliverables — ${trimmed}`.slice(0, 500),
    }),
  };
}

export type FollowUpAddressing =
  | { ok: true; index: number; progress: TeamProgress | null }
  | { ok: false; reason: string };

/**
 * A follow-up on a finished team task, addressed to one member: the next run picks up at
 * that member (earlier members' work is kept, not re-run) and continues through the rest
 * of the team. Marks the stage `pending` with `followUp`, which planTeamResume() starts
 * from. Every earlier stage must have completed in the last run, with the same roster —
 * otherwise there is no output to pick up from and the reason says so. The first member
 * needs nothing recorded: `progress: null` there means "run the whole team".
 */
export function addressFollowUpToMember(
  p: TeamProgress | null,
  members: TeamRosterMember[],
  memberId: string,
  message: string,
): FollowUpAddressing {
  const index = members.findIndex((m) => m.id === memberId);
  if (index < 0) return { ok: false, reason: "That member isn't on this task's team." };
  const trimmed = message.trim();
  if (!trimmed) return { ok: false, reason: "The follow-up is empty." };
  const target = members[index];
  if (!p) {
    if (index === 0) return { ok: true, index, progress: null };
    return { ok: false, reason: `The team hasn't finished a run yet, so there is no earlier work for "${target.name}" to pick up from. Send it to the whole team instead.` };
  }
  for (let i = 0; i < index; i++) {
    const stage = p.stages[i];
    if (stage?.memberId !== members[i].id) {
      return { ok: false, reason: `The team's members changed since its last run, so the pipeline can't pick up at "${target.name}". Send it to the whole team instead.` };
    }
    if (stage.status !== "completed") {
      return { ok: false, reason: `"${members[i].name}" didn't finish in the last run, so the pipeline can't skip ahead to "${target.name}". Send it to "${members[i].name}" or the whole team instead.` };
    }
  }
  const previous = p.stages[index]?.memberId === target.id ? p.stages[index] : undefined;
  const stage: TeamStageProgress = {
    memberId: target.id,
    name: target.name,
    status: "pending",
    startedAt: null,
    finishedAt: null,
    note: `Follow-up — ${trimmed}`.slice(0, 500),
    ...(target.requiresApproval ? { requiresApproval: true } : {}),
    output: previous?.output ?? null,
    followUp: truncate(trimmed, MAX_NOTE_CHARS),
  };
  const later: TeamStageProgress[] = members.slice(index + 1).map((m) => ({
    memberId: m.id,
    name: m.name,
    status: "pending",
    startedAt: null,
    finishedAt: null,
    note: null,
    ...(m.requiresApproval ? { requiresApproval: true } : {}),
  }));
  return { ok: true, index, progress: { ...p, finishedAt: null, stages: [...p.stages.slice(0, index), stage, ...later] } };
}

/**
 * Why a message sent to a running team task, addressed to `memberId`, can't be delivered
 * in this run — that member's stage already finished — or null when it can (the member is
 * working now, or still to come). Such a message waits until that member's stage starts.
 */
export function liveMessageBlocker(p: TeamProgress | null, members: TeamRosterMember[], memberId: string): string | null {
  const member = members.find((m) => m.id === memberId);
  if (!member) return "That member isn't on this task's team.";
  const stage = p?.stages.find((s) => s.memberId === memberId);
  if (stage && stage.status !== "pending" && stage.status !== "running") {
    return `"${member.name}" has already finished in this run. Send it to the member working now, or as a follow-up once the run ends.`;
  }
  return null;
}

/**
 * Where a team pipeline should pick up, given what a previous run recorded. Only an
 * approval decision or a follow-up addressed to a member (addressFollowUpToMember) makes
 * a run skip ahead: a stage waiting on a revision or a follow-up is re-run (a follow-up
 * stage left `running` by a rate limit too, rather than restarting the team),
 * otherwise the stage after the latest approved gate runs next. Everything else (no
 * decision, or the roster no longer matches the stages already done) returns null and
 * the pipeline starts from the first member as before.
 */
export function planTeamResume(progress: TeamProgress | null, members: TeamRosterMember[], now: Date): TeamResumePlan | null {
  if (!progress || members.length === 0) return null;
  const stages = progress.stages;

  let startIndex = stages.findIndex((s) =>
    (s.status === "pending" && (s.revisionFeedback || s.followUp)) || (s.status === "running" && s.followUp));
  if (startIndex < 0) {
    let lastApproved = -1;
    stages.forEach((s, i) => { if (s.approval === "approved") lastApproved = i; });
    if (lastApproved < 0) return null;
    startIndex = lastApproved + 1;
  }
  if (startIndex >= members.length) return null;
  for (let i = 0; i < startIndex; i++) {
    if (stages[i]?.memberId !== members[i].id || stages[i].status !== "completed") return null;
  }

  const startStage = stages[startIndex]?.memberId === members[startIndex].id ? stages[startIndex] : undefined;
  const before = startIndex > 0 ? stages[startIndex - 1] : undefined;
  const revision = startStage?.revisionFeedback
    ? { feedback: startStage.revisionFeedback, previousOutput: startStage.output ?? "" }
    : null;
  const followUp = startStage?.followUp
    ? { message: startStage.followUp, previousOutput: startStage.output ?? "" }
    : null;

  const kept = stages.slice(0, startIndex);
  const fresh: TeamStageProgress[] = members.slice(startIndex).map((m) => ({
    memberId: m.id,
    name: m.name,
    status: "pending",
    startedAt: null,
    finishedAt: null,
    note: null,
    ...(m.requiresApproval ? { requiresApproval: true } : {}),
  }));

  return {
    startIndex,
    progress: { ...progress, startedAt: progress.startedAt || now.toISOString(), finishedAt: null, stages: [...kept, ...fresh] },
    previousOutput: before?.output ?? "",
    previousApproved: before?.approval === "approved",
    approvalNote: before?.approval === "approved" ? before.approvalNote ?? null : null,
    revision,
    followUp,
    freshStage: !startStage || startStage.status !== "running",
    inputTokens: kept.reduce((n, s) => n + (s.inputTokens ?? 0), 0),
    outputTokens: kept.reduce((n, s) => n + (s.outputTokens ?? 0), 0),
  };
}

/**
 * The pipeline ended at `index` without finishing: `failed` for an error, `stopped`
 * for a deliberate halt (budget reached). Every later stage becomes `skipped`.
 */
export function markStageEnded(
  p: TeamProgress,
  index: number,
  status: "failed" | "stopped",
  note: string | null,
  now: Date,
  details?: Omit<StageResultDetails, "output">,
): TeamProgress {
  const iso = now.toISOString();
  return {
    ...p,
    finishedAt: iso,
    stages: p.stages.map((s, i) => {
      if (i === index) return { ...s, status, finishedAt: iso, note: note ? note.slice(0, 500) : null, ...resultPatch(details) };
      if (i > index && s.status === "pending") return { ...s, status: "skipped" };
      return s;
    }),
  };
}

export function serializeTeamProgress(p: TeamProgress): string {
  return JSON.stringify(p);
}

/** Lenient parse of the stored JSON — anything malformed yields null rather than throwing. */
export function parseTeamProgress(raw: string | null | undefined): TeamProgress | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const o = data as Record<string, unknown>;
  if (!Array.isArray(o.stages)) return null;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const stages: TeamStageProgress[] = [];
  for (const s of o.stages) {
    if (!s || typeof s !== "object") continue;
    const st = s as Record<string, unknown>;
    const name = str(st.name);
    if (!name) continue;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    stages.push({
      memberId: str(st.memberId) ?? "",
      name,
      status: STATUSES.includes(st.status as TeamStageStatus) ? (st.status as TeamStageStatus) : "pending",
      startedAt: str(st.startedAt),
      finishedAt: str(st.finishedAt),
      note: str(st.note),
      ...(st.requiresApproval === true && { requiresApproval: true }),
      ...(str(st.output) !== null && { output: str(st.output) }),
      ...(num(st.inputTokens) !== undefined && { inputTokens: num(st.inputTokens) }),
      ...(num(st.outputTokens) !== undefined && { outputTokens: num(st.outputTokens) }),
      ...(num(st.cacheReadTokens) !== undefined && { cacheReadTokens: num(st.cacheReadTokens) }),
      ...(num(st.cacheCreationTokens) !== undefined && { cacheCreationTokens: num(st.cacheCreationTokens) }),
      ...(num(st.costUsd) !== undefined && { costUsd: num(st.costUsd) }),
      ...(st.approval === "approved" && { approval: "approved" as const }),
      ...(str(st.approvedAt) !== null && { approvedAt: str(st.approvedAt) }),
      ...(str(st.approvalNote) !== null && { approvalNote: str(st.approvalNote) }),
      ...(str(st.revisionFeedback) !== null && { revisionFeedback: str(st.revisionFeedback) }),
      ...(parseStageFiles(st.files) && { files: parseStageFiles(st.files) }),
      ...(num(st.filesOmitted) !== undefined && { filesOmitted: num(st.filesOmitted) }),
      ...(parseRunSettings(st.runSettings) && { runSettings: parseRunSettings(st.runSettings) }),
    });
  }
  return {
    teamId: str(o.teamId) ?? "",
    teamName: str(o.teamName) ?? "",
    startedAt: str(o.startedAt) ?? "",
    finishedAt: str(o.finishedAt),
    stages,
  };
}

export interface TeamStageView {
  key: string;
  name: string;
  status: TeamStageDisplayStatus;
  startedAt: string | null;
  finishedAt: string | null;
  note: string | null;
  requiresApproval: boolean;
  /** What the stage produced — shown for a stage waiting on approval so it can be reviewed. */
  output: string | null;
  /** Tokens the stage used, once it has finished (null while running or never run). */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  /** Cost at API prices worked out by the run (null when not recorded — older runs). */
  costUsd: number | null;
  /** Files the stage wrote (recorded when it stopped for approval; null = not recorded). */
  files: StageFile[] | null;
  filesOmitted: number;
  /** Model/effort the stage ran with and why (null = not recorded, or not run yet). */
  runSettings: StageRunInfo | null;
}

export interface TeamProgressView {
  stages: TeamStageView[];
  completed: number;
  total: number;
  /** Index of the stage working right now, if any. */
  currentIndex: number | null;
  /** Index of the stage waiting for a human to approve it, if any. */
  awaitingIndex: number | null;
  /** True when the stages come from a recorded run, false when only the roster is known. */
  hasRun: boolean;
}

const ACTIVE_TASK_STATUSES = new Set(["running"]);
const WAITING_TASK_STATUSES = new Set(["pending", "paused", "throttled", "backlog", AWAITING_APPROVAL_STATUS]);

/**
 * Combine the recorded progress with the task's current status (and the team's
 * roster, for a task that hasn't run yet) into what the tracker should show.
 *
 * A stage recorded as `running` is only really running while the task is — if the
 * task has since been paused (rate limit) it shows as `paused`, and if it was
 * killed/timed out/crashed it shows as `interrupted`.
 */
export function buildTeamProgressView(
  progress: TeamProgress | null,
  roster: TeamRosterMember[],
  taskStatus: string,
): TeamProgressView {
  if (!progress || progress.stages.length === 0) {
    return {
      stages: roster.map((m) => ({
        key: m.id, name: m.name, status: "pending", startedAt: null, finishedAt: null, note: null,
        requiresApproval: Boolean(m.requiresApproval), output: null, inputTokens: null, outputTokens: null,
        cacheReadTokens: null, cacheCreationTokens: null, costUsd: null, files: null, filesOmitted: 0, runSettings: null,
      })),
      completed: 0,
      total: roster.length,
      currentIndex: null,
      awaitingIndex: null,
      hasRun: false,
    };
  }
  const taskActive = ACTIVE_TASK_STATUSES.has(taskStatus);
  let currentIndex: number | null = null;
  let awaitingIndex: number | null = null;
  const stages = progress.stages.map((s, i): TeamStageView => {
    let status: TeamStageDisplayStatus = s.status;
    if (s.status === "awaiting_approval") {
      // Only a task that is still waiting can be approved; one cancelled while it waited
      // ended at this stage.
      if (taskStatus === AWAITING_APPROVAL_STATUS) awaitingIndex = i;
      else status = "stopped";
    } else if (s.status === "running") {
      if (taskActive) currentIndex = i;
      else status = WAITING_TASK_STATUSES.has(taskStatus) ? "paused" : "interrupted";
    } else if (s.status === "pending" && !taskActive && !WAITING_TASK_STATUSES.has(taskStatus)) {
      // The run ended (killed, crashed) before reaching this stage.
      status = "skipped";
    }
    return {
      key: s.memberId || `${i}-${s.name}`, name: s.name, status, startedAt: s.startedAt, finishedAt: s.finishedAt,
      note: status === "stopped" && s.status === "awaiting_approval" ? s.note ?? "Not approved" : s.note,
      requiresApproval: Boolean(s.requiresApproval),
      output: s.output ?? null,
      inputTokens: s.inputTokens ?? null,
      outputTokens: s.outputTokens ?? null,
      cacheReadTokens: s.cacheReadTokens ?? null,
      cacheCreationTokens: s.cacheCreationTokens ?? null,
      costUsd: s.costUsd ?? null,
      files: s.files ?? null,
      filesOmitted: s.filesOmitted ?? 0,
      runSettings: s.runSettings ?? null,
    };
  });
  return {
    stages,
    completed: stages.filter((s) => s.status === "completed" || s.status === "awaiting_approval").length,
    total: stages.length,
    currentIndex,
    awaitingIndex,
    hasRun: true,
  };
}

/** Prefix for a log line produced by a team member, e.g. "[Reviewer] ". */
export function memberLogPrefix(member: string | null | undefined): string {
  return member ? `[${member}] ` : "";
}
