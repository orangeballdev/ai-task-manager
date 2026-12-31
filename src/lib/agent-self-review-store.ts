/**
 * Agents learn from feedback — the DB side and the model call (pure rules in
 * src/lib/agent-self-review.ts). Shared by the agent page (/api/agents/{id}/reviews*,
 * /suggestions*, /instructions*), the public /api/v1/agents/{id}/… routes, the MCP agent tools,
 * the Inbox (`agent_suggestion` items) and the worker (selfReviewTick from runAgentCycleTick).
 *
 * - **Feedback** (`AgentFeedback`): recordAgentFeedback() is called where the user decides on a
 *   task (request changes, approve, Kanban "done", all files approved), where a PR merge marks it
 *   done, and where it's marked done automatically — so a cycle sees who approved what, and the
 *   review counts what's new. Never throws, never blocks the decision.
 * - **Self-review** (`AgentReview` + `AgentSuggestion`): runSelfReview() — skipped without a model
 *   call when there isn't enough new feedback or a budget doesn't allow it; otherwise one call on
 *   the strong tier whose usage counts toward the agent's token budgets (agentSpend()). Note
 *   changes that loosen no restriction are applied right away unless the agent's
 *   requireMemoryApproval is on (applyNoteChange()); everything else waits for the user.
 * - **Instructions history** (`AgentInstructionVersion`): every change — manual edit, approved
 *   suggestion, restore — is a version; restoreInstructionVersion() brings one back.
 */
import { prisma } from "./db";
import { context } from "@opentelemetry/api";
import {
  AUTO_APPLIED,
  MAX_PENDING_SUGGESTIONS,
  REVIEW_MAX_OUTPUT_TOKENS,
  SELF_REVIEW_SYSTEM_PROMPT,
  approvedInstructions,
  autoApplies,
  buildReviewPrompt,
  countFeedback,
  estimateReviewTokens,
  evidenceIndex,
  evidenceKeys,
  nextSelfReviewAt,
  noteOpsToMemoryUpdate,
  noteOpsWeaken,
  normalizeInstructions,
  parseReviewReply,
  planRestore,
  reviewSkipReason,
  selfReviewDue,
  serializeReview,
  serializeSuggestion,
  serializeVersion,
  staleReason,
  type FeedbackFailure,
  type FeedbackProposal,
  type FeedbackReview,
  type PublicAgentReview,
  type PublicAgentSuggestion,
  type PublicInstructionVersion,
  type RejectedSuggestion,
  type ReviewInput,
  type ReviewTrigger,
} from "./agent-self-review";
import type { ReviewApprovalSource } from "./agents";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type ReviewServiceResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): ReviewServiceResult<never> {
  return { ok: false, status, code, message };
}

const DAY_MS = 86_400_000;
/** The first review of an agent looks back this far at most. */
const FIRST_REVIEW_LOOKBACK_MS = 30 * DAY_MS;
/** A review left "running" this long was interrupted (worker restart). */
const STALE_REVIEW_MS = 15 * 60_000;
const FEEDBACK_TEXT_MAX = 2000;
const CYCLE_LABEL = "agent-cycle";

// ---------------------------------------------------------------------------------------
// Feedback on an agent's tasks
// ---------------------------------------------------------------------------------------

export type FeedbackKind = "changes_requested" | "approved";

/**
 * Record a decision on a task owned by an agent (no-op for other tasks and for cycle planning
 * runs). `source`: "user" (the user decided), "pr_merged" (its PR was merged), "auto" (marked done
 * automatically). Fire-and-forget: never throws.
 */
export async function recordAgentFeedback(taskId: string, kind: FeedbackKind, source: ReviewApprovalSource, text?: string | null, db: Db = prisma): Promise<void> {
  try {
    const t: { agentId: string | null; labels: string | null } | null = await db.task.findUnique({ where: { id: taskId }, select: { agentId: true, labels: true } });
    if (!t?.agentId || (t.labels ?? "").includes(CYCLE_LABEL)) return;
    const clean = text?.trim() ? text.trim().slice(0, FEEDBACK_TEXT_MAX) : null;
    await db.agentFeedback.create({ data: { agentId: t.agentId, taskId, kind, source, text: clean } });
  } catch {
    // Feedback is a learning signal; it must never break the decision itself.
  }
}

/** For the cycle summary: per task, who approved it (latest approval) and the user's latest comments. */
export async function feedbackByTask(taskIds: string[], db: Db = prisma): Promise<Map<string, { approval: ReviewApprovalSource | null; comments: string[] }>> {
  const out = new Map<string, { approval: ReviewApprovalSource | null; comments: string[] }>();
  if (taskIds.length === 0) return out;
  const rows: { taskId: string; kind: string; source: string; text: string | null }[] = await db.agentFeedback
    .findMany({ where: { taskId: { in: taskIds } }, orderBy: { createdAt: "desc" }, take: 200, select: { taskId: true, kind: true, source: true, text: true } })
    .catch(() => []);
  for (const r of rows) {
    const cur = out.get(r.taskId) ?? { approval: null, comments: [] };
    if (r.kind === "approved" && cur.approval === null) cur.approval = (["user", "pr_merged", "auto"].includes(r.source) ? r.source : "user") as ReviewApprovalSource;
    if (r.text && (r.kind === "changes_requested" || r.source === "user")) cur.comments.push(r.text);
    out.set(r.taskId, cur);
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Instructions history
// ---------------------------------------------------------------------------------------

/** Store a version of the instructions (manual edit, approved suggestion, restore, creation). */
export async function recordInstructionVersion(
  agentId: string,
  text: string,
  source: "created" | "edit" | "suggestion" | "restore",
  actor: string | null,
  extra: { suggestionId?: string | null; restoredFromId?: string | null } = {},
  db: Db = prisma,
): Promise<void> {
  await db.agentInstructionVersion.create({
    data: { agentId, text, source, actor: actor ?? null, suggestionId: extra.suggestionId ?? null, restoredFromId: extra.restoredFromId ?? null },
  });
}

/** Instruction versions, newest first. */
export async function listInstructionVersions(agentId: unknown, input: { limit?: unknown } = {}, db: Db = prisma): Promise<ReviewServiceResult<{ agentId: string; versions: PublicInstructionVersion[] }>> {
  const a = await loadAgent(agentId, db);
  if (!a.ok) return a;
  const limit = Math.min(100, Math.max(1, Number(input.limit) || 30));
  const rows = await db.agentInstructionVersion.findMany({ where: { agentId: a.value.id }, orderBy: { createdAt: "desc" }, take: limit });
  const current = normalizeInstructions(a.value.instructions);
  let marked = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const versions = rows.map((r: any) => {
    const isCurrent = !marked && normalizeInstructions(r.text) === current;
    if (isCurrent) marked = true;
    return serializeVersion(r, isCurrent);
  });
  return { ok: true, value: { agentId: a.value.id, versions } };
}

/**
 * Bring back an earlier version of the instructions (recorded as a new "restore" version).
 * Pending instruction suggestions made against the replaced text become stale.
 */
export async function restoreInstructionVersion(agentId: unknown, versionId: unknown, actor: string | null, db: Db = prisma): Promise<ReviewServiceResult<{ agentId: string; instructions: string; version: PublicInstructionVersion }>> {
  const a = await loadAgent(agentId, db);
  if (!a.ok) return a;
  if (typeof versionId !== "string" || !versionId.trim()) return fail(400, "invalid_request", "'versionId' is required.");
  const rows: { id: string; text: string }[] = await db.agentInstructionVersion.findMany({ where: { agentId: a.value.id }, select: { id: true, text: true } });
  const plan = planRestore(rows, versionId.trim(), a.value.instructions ?? "");
  if (!plan.ok) return fail(plan.status, plan.status === 404 ? "not_found" : "invalid_state", plan.message);
  await db.agent.update({ where: { id: a.value.id }, data: { instructions: plan.value.text } });
  const row = await db.agentInstructionVersion.create({ data: { agentId: a.value.id, text: plan.value.text, source: "restore", actor, restoredFromId: plan.value.id } });
  await refreshStaleSuggestions(a.value.id, db);
  return { ok: true, value: { agentId: a.value.id, instructions: plan.value.text, version: serializeVersion(row, true) } };
}

// ---------------------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------------------

async function loadAgent(id: unknown, db: Db) {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  const row = await db.agent.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No agent with id '${id}'.`);
  return { ok: true as const, value: row };
}

async function activeNotes(agentId: string, db: Db): Promise<{ id: string; text: string }[]> {
  return db.agentMemoryNote.findMany({ where: { agentId, kind: "learned", status: "active" }, select: { id: true, text: true }, orderBy: { createdAt: "asc" } });
}

/**
 * Marks the agent's pending suggestions stale when what they were made against changed (the
 * instructions were edited, a note was edited or deleted). Returns how many became stale.
 */
export async function refreshStaleSuggestions(agentId: string, db: Db = prisma): Promise<number> {
  const pending = await db.agentSuggestion.findMany({ where: { agentId, status: "pending" } });
  if (pending.length === 0) return 0;
  const a = await db.agent.findUnique({ where: { id: agentId }, select: { instructions: true } });
  if (!a) return 0;
  const notes = await activeNotes(agentId, db);
  let n = 0;
  for (const row of pending) {
    const s = serializeSuggestion(row);
    const why = staleReason({ kind: s.kind, beforeText: s.beforeText, noteSnapshot: s.noteSnapshot }, { instructions: a.instructions ?? "", notes });
    if (!why) continue;
    const claim = await db.agentSuggestion.updateMany({ where: { id: row.id, status: "pending" }, data: { status: "stale", rejectReason: why, decidedAt: new Date(), decidedBy: "system" } });
    n += claim.count;
  }
  return n;
}

/** Pending suggestions of every agent, for the Inbox (stale ones are marked and left out first). */
export async function loadPendingSuggestions(db: Db = prisma): Promise<PublicAgentSuggestion[]> {
  const agents: { agentId: string }[] = await db.agentSuggestion.findMany({ where: { status: "pending" }, select: { agentId: true }, distinct: ["agentId"] });
  for (const { agentId } of agents) await refreshStaleSuggestions(agentId, db);
  const rows = await db.agentSuggestion.findMany({ where: { status: "pending" }, orderBy: { createdAt: "desc" }, take: 200 });
  return rows.map(serializeSuggestion);
}

export interface SuggestionDecision {
  decision?: unknown;
  /** approve: the edited text to apply instead (instructions: the whole text; notes: one edited note's text). */
  text?: unknown;
  /** reject: why (remembered, so it isn't proposed again without new evidence). */
  reason?: unknown;
}

/**
 * Approve (optionally edited) or reject a suggestion. Approving an instructions edit writes the
 * text and records a version; approving a notes change goes through the memory update (cap and
 * all). A suggestion whose instructions or notes changed since it was made is marked stale (409
 * `suggestion_stale`) instead of overwriting the newer text.
 */
export async function decideSuggestion(id: unknown, input: SuggestionDecision, actor: string | null, db: Db = prisma): Promise<ReviewServiceResult<PublicAgentSuggestion>> {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  if (input.decision !== "approve" && input.decision !== "reject") return fail(400, "invalid_request", "'decision' must be \"approve\" or \"reject\".");
  for (const k of ["text", "reason"] as const) {
    if (input[k] !== undefined && input[k] !== null && typeof input[k] !== "string") return fail(400, "invalid_request", `'${k}' must be a string.`);
  }
  const row = await db.agentSuggestion.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No suggestion with id '${id}'.`);
  if (row.status !== "pending") return fail(409, row.status === "stale" ? "suggestion_stale" : "already_decided", row.status === "stale" ? `This suggestion is out of date: ${row.rejectReason ?? "what it changes was edited since."} Run a new review instead.` : `This suggestion was already ${row.status}.`);
  const s = serializeSuggestion(row);
  const now = new Date();

  if (input.decision === "reject") {
    const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 500) : null;
    const claim = await db.agentSuggestion.updateMany({ where: { id: row.id, status: "pending" }, data: { status: "rejected", rejectReason: reason, decidedAt: now, decidedBy: actor } });
    if (claim.count !== 1) return fail(409, "already_decided", "This suggestion was just decided.");
    return { ok: true, value: serializeSuggestion(await db.agentSuggestion.findUnique({ where: { id: row.id } })) };
  }

  const agent = await db.agent.findUnique({ where: { id: row.agentId } });
  if (!agent) return fail(404, "not_found", "The agent no longer exists.");
  const why = staleReason({ kind: s.kind, beforeText: s.beforeText, noteSnapshot: s.noteSnapshot }, { instructions: agent.instructions ?? "", notes: await activeNotes(agent.id, db) });
  if (why) {
    await db.agentSuggestion.updateMany({ where: { id: row.id, status: "pending" }, data: { status: "stale", rejectReason: why, decidedAt: now, decidedBy: "system" } });
    return fail(409, "suggestion_stale", `${why} The newer text was kept. Run a new review to get an up-to-date suggestion.`);
  }
  // Claim first, so two approvals can't both apply it.
  const claim = await db.agentSuggestion.updateMany({ where: { id: row.id, status: "pending" }, data: { status: "approved", decidedAt: now, decidedBy: actor } });
  if (claim.count !== 1) return fail(409, "already_decided", "This suggestion was just decided.");
  const edited = typeof input.text === "string" && input.text.trim() ? input.text : null;

  if (s.kind === "instructions") {
    const text = approvedInstructions(s.afterText ?? "", edited);
    if (!text.ok) {
      await db.agentSuggestion.update({ where: { id: row.id }, data: { status: "pending", decidedAt: null, decidedBy: null } });
      return fail(400, "invalid_request", text.message);
    }
    await db.agent.update({ where: { id: agent.id }, data: { instructions: text.value } });
    await recordInstructionVersion(agent.id, text.value, "suggestion", actor, { suggestionId: row.id }, db);
    await db.agentSuggestion.update({ where: { id: row.id }, data: { appliedText: text.value } });
    await refreshStaleSuggestions(agent.id, db);
  } else {
    const ops = s.noteOps ?? { edit: [], remove: [] };
    // An edited approval rewords the (single) note it edits, e.g. the merged note.
    const edit = edited && ops.edit.length === 1 ? [{ id: ops.edit[0].id, text: edited }] : ops.edit;
    const { updateAgentMemory } = await import("./agent-memory-store");
    const r = await updateAgentMemory(agent.id, noteOpsToMemoryUpdate({ edit, remove: ops.remove }), now, db);
    if (!r.ok) {
      await db.agentSuggestion.update({ where: { id: row.id }, data: { status: "pending", decidedAt: null, decidedBy: null } });
      return fail(r.status, r.code, r.message);
    }
    await db.agentSuggestion.update({ where: { id: row.id }, data: { appliedText: edit.length ? edit.map((e) => e.text).join("\n") : null } });
    await refreshStaleSuggestions(agent.id, db);
  }
  return { ok: true, value: serializeSuggestion(await db.agentSuggestion.findUnique({ where: { id: row.id } })) };
}

// ---------------------------------------------------------------------------------------
// The review
// ---------------------------------------------------------------------------------------

/** The review's model call; injectable for tests. Null = no usable model. */
export type ReviewCall = (prompt: string) => Promise<{ text: string; model: string; inputTokens: number; outputTokens: number; cost: number | null } | null>;

async function defaultReviewCall(prompt: string): ReturnType<ReviewCall> {
  const { callFastModel } = await import("./repo-memory-runtime");
  const r = await callFastModel(prompt, null, false, { system: SELF_REVIEW_SYSTEM_PROMPT, feature: "agent_self_review", maxOutputTokens: REVIEW_MAX_OUTPUT_TOKENS, tier: "strong" });
  if (!r) return null;
  const u = r.usage as { inputTokens?: number; outputTokens?: number; cacheCreationTokens?: number };
  return { text: r.text, model: r.model, inputTokens: (u.inputTokens ?? 0) + (u.cacheCreationTokens ?? 0), outputTokens: u.outputTokens ?? 0, cost: r.cost };
}

async function lastResultLine(taskId: string, db: Db): Promise<string | null> {
  const row = await db.taskLog.findFirst({ where: { taskId, level: { in: ["info", "error"] } }, orderBy: { createdAt: "desc" }, select: { content: true } });
  return row?.content ? String(row.content).slice(0, 400) : null;
}

/** Everything a review reads, since `since` (feedback) — bounded by REVIEW_INPUT_CAPS when rendered. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadReviewInput(a: any, since: Date, now: Date, db: Db = prisma): Promise<ReviewInput> {
  const [proposals, feedback, failed, cycles, notes, rejected, deletedFailed] = await Promise.all([
    db.taskProposal.findMany({
      where: { agentId: a.id, status: { in: ["accepted", "dismissed"] }, decidedAt: { gt: since } },
      select: { id: true, title: true, status: true, dismissReason: true, decidedAt: true }, orderBy: { decidedAt: "desc" }, take: 40,
    }),
    db.agentFeedback.findMany({ where: { agentId: a.id, createdAt: { gt: since } }, orderBy: { createdAt: "desc" }, take: 60 }),
    db.task.findMany({
      where: { agentId: a.id, status: { in: ["failed", "timedout"] }, updatedAt: { gt: since }, NOT: { labels: { contains: CYCLE_LABEL } } },
      select: { id: true, title: true, status: true, updatedAt: true }, orderBy: { updatedAt: "desc" }, take: 10,
    }),
    db.agentCycle.findMany({ where: { agentId: a.id, status: { in: ["completed", "idle", "failed", "blocked"] } }, orderBy: { createdAt: "desc" }, take: 5, select: { createdAt: true, status: true, summary: true, triageReason: true, error: true } }),
    activeNotes(a.id, db),
    db.agentSuggestion.findMany({ where: { agentId: a.id, status: "rejected" }, orderBy: { decidedAt: "desc" }, take: 10 }),
    // Failed tasks deleted since, from their records (agent-history.ts).
    db.agentTaskRecord.findMany({ where: { agentId: a.id, isCycle: false, status: { in: ["failed", "timedout"] }, taskUpdatedAt: { gt: since } }, orderBy: { taskUpdatedAt: "desc" }, take: 10 }),
  ]);
  const taskIds = [...new Set(feedback.map((f: { taskId: string }) => f.taskId))] as string[];
  const titles = new Map<string, string>();
  if (taskIds.length) {
    const [live, deleted] = await Promise.all([
      db.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, title: true } }),
      db.agentTaskRecord.findMany({ where: { taskId: { in: taskIds } }, select: { taskId: true, title: true } }),
    ]);
    for (const t of live) titles.set(t.id, t.title);
    for (const t of deleted) titles.set(t.taskId, t.title);
  }
  const failures: FeedbackFailure[] = [];
  for (const t of failed) failures.push({ id: t.id, title: t.title, status: t.status, result: await lastResultLine(t.id, db), at: t.updatedAt });
  for (const r of deletedFailed) failures.push({ id: r.taskId, title: r.title, status: r.status, result: r.result, at: r.taskUpdatedAt });
  failures.sort((x, y) => y.at.getTime() - x.at.getTime()).splice(10);
  return {
    agentName: a.name,
    goal: a.goal,
    instructions: a.instructions ?? "",
    notes,
    proposals: proposals.map((p: { id: string; title: string; status: string; dismissReason: string | null; decidedAt: Date }): FeedbackProposal => ({ id: p.id, title: p.title, status: p.status === "accepted" ? "accepted" : "dismissed", reason: p.dismissReason, at: p.decidedAt })),
    reviews: feedback.map((f: { taskId: string; kind: string; source: string; text: string | null; createdAt: Date }): FeedbackReview => ({
      taskId: f.taskId, title: titles.get(f.taskId) ?? f.taskId, kind: f.kind === "approved" ? "approved" : "changes_requested", source: f.source, text: f.text, at: f.createdAt,
    })),
    failures,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cycles: cycles.map((c: any) => ({ at: c.createdAt, status: c.status, summary: c.summary ?? c.triageReason ?? c.error ?? null })),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rejected: rejected.map((r: any): RejectedSuggestion => {
      const s = serializeSuggestion(r);
      return { kind: s.kind, title: s.title, afterText: s.afterText, noteIds: s.noteOps ? [...s.noteOps.edit.map((e) => e.id), ...s.noteOps.remove] : [], reason: s.rejectReason, evidenceIds: evidenceKeys(s.evidence) };
    }),
    now,
  };
}

/**
 * Apply one of this review's note changes without asking, when it may (autoApplies()). Returns the
 * suggestion as it ended up, and why it wasn't applied when it should have been. The setting, the
 * notes and the instructions are read again: they may have changed while the model was thinking or
 * by the change before this one.
 */
async function applyNoteChange(s: PublicAgentSuggestion, db: Db): Promise<{ suggestion: PublicAgentSuggestion; problem?: string }> {
  const reread = async () => serializeSuggestion(await db.agentSuggestion.findUnique({ where: { id: s.id } }));
  if (s.kind !== "notes" || !s.noteOps) return { suggestion: s };
  try {
    const agent = await db.agent.findUnique({ where: { id: s.agentId }, select: { requireMemoryApproval: true, instructions: true } });
    if (!agent || !autoApplies({ kind: s.kind, weakens: s.weakensRestriction }, agent)) return { suggestion: s };
    if (noteOpsWeaken(s.noteOps, await activeNotes(s.agentId, db), agent.instructions ?? "")) {
      await db.agentSuggestion.update({ where: { id: s.id }, data: { weakens: true } });
      return { suggestion: await reread() };
    }
    const r = await decideSuggestion(s.id, { decision: "approve" }, AUTO_APPLIED, db);
    return r.ok ? { suggestion: r.value } : { suggestion: await reread(), problem: r.message };
  } catch (err) {
    // Back to the user: if the change did get through, the suggestion shows as out of date.
    await db.agentSuggestion.updateMany({ where: { id: s.id, decidedBy: AUTO_APPLIED }, data: { status: "pending", decidedAt: null, decidedBy: null } });
    return { suggestion: await reread(), problem: err instanceof Error ? err.message : String(err) };
  }
}

export interface ReviewOutcome extends PublicAgentReview {
  suggestions: PublicAgentSuggestion[];
}

/**
 * Run one self-review of an agent. Skipped (recorded, no model call) when there's too little new
 * feedback, too many suggestions still wait, or the agent's token budget can't cover the call.
 * Otherwise one call on the strong tier; its tokens and cost are recorded on the review and count
 * toward the agent's budgets. 409 while another review of the agent is running.
 */
export async function runSelfReview(
  agentId: unknown,
  opts: { trigger?: ReviewTrigger; now?: Date; call?: ReviewCall } = {},
  db: Db = prisma,
): Promise<ReviewServiceResult<ReviewOutcome>> {
  const loaded = await loadAgent(agentId, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  const now = opts.now ?? new Date();
  const trigger = opts.trigger ?? "manual";
  const running = await db.agentReview.findFirst({ where: { agentId: a.id, status: "running", createdAt: { gt: new Date(now.getTime() - STALE_REVIEW_MS) } } });
  if (running) return fail(409, "review_in_flight", `${a.name} is already reviewing its feedback.`);

  const since = new Date(Math.max(a.lastSelfReviewAt ? new Date(a.lastSelfReviewAt).getTime() : 0, new Date(a.createdAt).getTime(), now.getTime() - FIRST_REVIEW_LOOKBACK_MS));
  const input = await loadReviewInput(a, since, now, db);
  const counts = countFeedback(input);
  const pending = await db.agentSuggestion.count({ where: { agentId: a.id, status: "pending" } });
  const finishSkipped = async (summary: string): Promise<ReviewServiceResult<ReviewOutcome>> => {
    const row = await db.agentReview.create({ data: { agentId: a.id, trigger, status: "skipped", summary, feedbackCount: counts.total, createdAt: now, finishedAt: now } });
    await db.agent.update({ where: { id: a.id }, data: { lastSelfReviewAt: now } });
    return { ok: true, value: { ...serializeReview(row), suggestions: [] } };
  };
  const skip = reviewSkipReason(counts, trigger, pending);
  if (skip) return finishSkipped(skip);

  // Budgets: the call counts toward them like any other agent work.
  const { agentSpend } = await import("./agents-store");
  const { budgetBlockReason, budgetsOf, remainingBudget } = await import("./agents");
  const spend = await agentSpend(a.id, now, db);
  const blocked = budgetBlockReason(budgetsOf(a), spend);
  if (blocked) return finishSkipped(`Skipped: ${blocked}`);
  const prompt = buildReviewPrompt(input);
  const headroom = remainingBudget(budgetsOf(a), spend).tokens;
  const needed = estimateReviewTokens(prompt);
  if (headroom !== null && headroom < needed) return finishSkipped(`Skipped: a review needs about ${needed.toLocaleString("en-US")} tokens and only ${Math.max(0, Math.floor(headroom)).toLocaleString("en-US")} are left in the agent's budget.`);

  const review = await db.agentReview.create({ data: { agentId: a.id, trigger, status: "running", feedbackCount: counts.total, createdAt: now } });
  await db.agent.update({ where: { id: a.id }, data: { lastSelfReviewAt: now } });
  const finish = async (data: Record<string, unknown>) => serializeReview(await db.agentReview.update({ where: { id: review.id }, data: { finishedAt: new Date(), ...data } }));
  try {
    const { cycleContext } = await import("./agent-telemetry-runtime");
    const traced = cycleContext({ agentId: a.id, agentName: a.name, cycleId: review.id, kind: "cycle" });
    const r = await context.with(traced, () => (opts.call ?? defaultReviewCall)(prompt));
    if (!r) return { ok: true, value: { ...(await finish({ status: "failed", error: "No AI model was available for the review." })), suggestions: [] } };
    const usage = { model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cost: r.cost };
    const parsed = parseReviewReply(r.text, { instructions: input.instructions, notes: input.notes, evidence: evidenceIndex(input), rejected: input.rejected });
    if (!parsed) return { ok: true, value: { ...(await finish({ status: "failed", error: "The review's reply wasn't a JSON object.", ...usage })), suggestions: [] } };
    const created: PublicAgentSuggestion[] = [];
    for (const s of parsed.suggestions.slice(0, Math.max(0, MAX_PENDING_SUGGESTIONS - pending))) {
      const row = await db.agentSuggestion.create({
        data: {
          agentId: a.id, reviewId: review.id, kind: s.kind, title: s.title, explanation: s.explanation,
          evidence: JSON.stringify(s.evidence), beforeText: s.beforeText, afterText: s.afterText,
          noteOps: s.noteOps ? JSON.stringify(s.noteOps) : null, noteSnapshot: s.noteSnapshot ? JSON.stringify(s.noteSnapshot) : null, weakens: s.weakens,
        },
      });
      created.push(serializeSuggestion(row));
    }
    const outcome: string[] = [];
    for (const [i, s] of created.entries()) {
      const applied = await applyNoteChange(s, db);
      created[i] = applied.suggestion;
      if (applied.suggestion.decidedBy === AUTO_APPLIED) outcome.push(`Applied to its notes: “${s.title}”.`);
      else if (applied.problem) outcome.push(`Not applied: “${s.title}” (${applied.problem})`);
    }
    const summary = [parsed.summary || (created.length ? "" : "No changes needed."), ...outcome, parsed.warnings.length ? `(${parsed.warnings.join(" ")})` : ""].filter(Boolean).join(" ").slice(0, 2000);
    const value = await finish({ status: "completed", summary: summary || null, suggestionCount: created.length, ...usage });
    return { ok: true, value: { ...value, suggestions: created } };
  } catch (err) {
    return { ok: true, value: { ...(await finish({ status: "failed", error: `The review failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000) })), suggestions: [] } };
  }
}

/** The worker's hook (from runAgentCycleTick): fail interrupted reviews, run every due one. */
export async function selfReviewTick(now: Date = new Date(), deps: { call?: ReviewCall } = {}, db: Db = prisma): Promise<{ reviewed: string[]; skipped: string[] }> {
  const out = { reviewed: [] as string[], skipped: [] as string[] };
  await db.agentReview.updateMany({ where: { status: "running", createdAt: { lt: new Date(now.getTime() - STALE_REVIEW_MS) } }, data: { status: "failed", error: "The review was interrupted (worker restart).", finishedAt: now } }).catch(() => {});
  const agents = await db.agent.findMany({ where: { status: "active", selfReviewEnabled: true } });
  for (const a of agents) {
    if (!selfReviewDue({ selfReviewEnabled: a.selfReviewEnabled, status: a.status, lastSelfReviewAt: a.lastSelfReviewAt, createdAt: a.createdAt }, now)) continue;
    const r = await runSelfReview(a.id, { trigger: "schedule", now, call: deps.call }, db);
    if (r.ok) (r.value.status === "skipped" ? out.skipped : out.reviewed).push(a.name);
  }
  return out;
}

export interface SelfReviewOverview {
  agentId: string;
  enabled: boolean;
  /** Note changes wait for the user too; off, a review applies them itself unless one loosens a rule. */
  requireMemoryApproval: boolean;
  lastReviewAt: string | null;
  nextReviewAt: string | null;
  reviews: PublicAgentReview[];
  pending: PublicAgentSuggestion[];
  /** Decided suggestions (approved, rejected, stale), newest first. */
  decided: PublicAgentSuggestion[];
  versions: PublicInstructionVersion[];
  /** Tokens and cost of all reviews over the last 7 days. */
  weekTokens: number;
  weekCostUsd: number;
}

/** The agent page's Self-review tab (and list_agent_reviews): history, suggestions and versions. */
export async function getSelfReview(agentId: unknown, input: { limit?: unknown } = {}, db: Db = prisma): Promise<ReviewServiceResult<SelfReviewOverview>> {
  const loaded = await loadAgent(agentId, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  await refreshStaleSuggestions(a.id, db);
  const limit = Math.min(50, Math.max(1, Number(input.limit) || 10));
  const since = new Date(Date.now() - 7 * DAY_MS);
  const [reviews, pending, decided, versions, week] = await Promise.all([
    db.agentReview.findMany({ where: { agentId: a.id }, orderBy: { createdAt: "desc" }, take: limit }),
    db.agentSuggestion.findMany({ where: { agentId: a.id, status: "pending" }, orderBy: { createdAt: "desc" } }),
    db.agentSuggestion.findMany({ where: { agentId: a.id, status: { not: "pending" } }, orderBy: { decidedAt: "desc" }, take: 20 }),
    listInstructionVersions(a.id, { limit: 30 }, db),
    db.agentReview.aggregate({ where: { agentId: a.id, createdAt: { gte: since } }, _sum: { inputTokens: true, outputTokens: true, cost: true } }),
  ]);
  const next = nextSelfReviewAt({ selfReviewEnabled: a.selfReviewEnabled, status: a.status, lastSelfReviewAt: a.lastSelfReviewAt, createdAt: a.createdAt });
  return {
    ok: true,
    value: {
      agentId: a.id,
      enabled: a.selfReviewEnabled,
      requireMemoryApproval: a.requireMemoryApproval ?? false,
      lastReviewAt: a.lastSelfReviewAt ? new Date(a.lastSelfReviewAt).toISOString() : null,
      nextReviewAt: next ? next.toISOString() : null,
      reviews: reviews.map(serializeReview),
      pending: pending.map(serializeSuggestion),
      decided: decided.map(serializeSuggestion),
      versions: versions.ok ? versions.value.versions : [],
      weekTokens: (week._sum.inputTokens ?? 0) + (week._sum.outputTokens ?? 0),
      weekCostUsd: week._sum.cost ?? 0,
    },
  };
}

/** One suggestion (for the Inbox detail and the decision routes), or 404. */
export async function getSuggestion(id: unknown, db: Db = prisma): Promise<ReviewServiceResult<PublicAgentSuggestion>> {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  const row = await db.agentSuggestion.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No suggestion with id '${id}'.`);
  return { ok: true, value: serializeSuggestion(row) };
}
