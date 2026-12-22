/**
 * "Request changes" on a suggested task — the DB side and the model call (pure rules in
 * proposal-revision.ts). requestProposalChanges() (the Inbox, /api/v1, MCP) moves the proposal from
 * `pending` to `revising` and queues a ProposalRevision; the worker's proposalRevisionTick() rewrites
 * it with one strong-tier call and puts it back to `pending`, so it waits in the Inbox again. When the
 * rewrite fails, the proposal comes back unchanged with the reason. No task is ever created here.
 */
import { context } from "@opentelemetry/api";
import { prisma } from "./db";
import {
  REVISION_MAX_OUTPUT_TOKENS,
  REVISION_SYSTEM_PROMPT,
  STALE_REVISION_MS,
  buildRevisionPrompt,
  estimateRevisionTokens,
  parseRevisionFeedback,
  parseRevisionReply,
  revisionDiff,
} from "./proposal-revision";
import { parseTaskPlan } from "./task-suggestions";
import type { InboxProposalRevision } from "./inbox";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** The rewrite's model call; injectable for tests. Null = no usable model. */
export type RevisionCall = (prompt: string) => Promise<{ text: string; model: string; inputTokens: number; outputTokens: number; cost: number | null } | null>;

async function defaultRevisionCall(prompt: string): ReturnType<RevisionCall> {
  const { callFastModel } = await import("./repo-memory-runtime");
  const r = await callFastModel(prompt, null, false, { system: REVISION_SYSTEM_PROMPT, feature: "proposal_revision", maxOutputTokens: REVISION_MAX_OUTPUT_TOKENS, tier: "strong" });
  if (!r) return null;
  const u = r.usage as { inputTokens?: number; outputTokens?: number; cacheCreationTokens?: number };
  return { text: r.text, model: r.model, inputTokens: (u.inputTokens ?? 0) + (u.cacheCreationTokens ?? 0), outputTokens: u.outputTokens ?? 0, cost: r.cost };
}

type RequestResult =
  | { ok: true; value: { id: string; status: "revising"; revisionId: string } }
  | { ok: false; status: number; code: string; message: string };

export async function requestProposalChanges(id: unknown, body: { feedback?: unknown }, db: Db = prisma): Promise<RequestResult> {
  if (typeof id !== "string" || !id.trim()) return { ok: false, status: 400, code: "invalid_request", message: "'id' is required." };
  const parsed = parseRevisionFeedback(body.feedback);
  if (!parsed.ok) return { ok: false, status: 400, code: "invalid_request", message: parsed.message };
  return db.$transaction(async (tx: Db): Promise<RequestResult> => {
    // Claimed on its status, so it can't be approved and rewritten at once.
    const claim = await tx.taskProposal.updateMany({ where: { id: id.trim(), status: "pending" }, data: { status: "revising" } });
    const p = await tx.taskProposal.findUnique({ where: { id: id.trim() } });
    if (!p) return { ok: false, status: 404, code: "not_found", message: `No suggested task with id '${id}'.` };
    if (claim.count !== 1) {
      return { ok: false, status: 409, code: "conflict", message: p.status === "revising" ? "That suggestion is already being rewritten." : `That suggestion was already ${p.status}.` };
    }
    const rev = await tx.proposalRevision.create({
      data: { proposalId: p.id, agentId: p.agentId, feedback: parsed.feedback, beforeTitle: p.title, beforeDescription: p.description },
    });
    return { ok: true, value: { id: p.id, status: "revising", revisionId: rev.id } };
  });
}

/** Ends a revision and puts its proposal back in the Inbox, together. False = it had already ended. */
async function finishRevision(id: string, proposalId: string, data: Record<string, unknown>, proposal: Record<string, unknown>, db: Db): Promise<boolean> {
  return db.$transaction(async (tx: Db) => {
    const ended = await tx.proposalRevision.updateMany({ where: { id, status: "running" }, data: { finishedAt: new Date(), ...data } });
    if (ended.count !== 1) return false;
    await tx.taskProposal.updateMany({ where: { id: proposalId, status: "revising" }, data: { ...proposal, status: "pending" } });
    return true;
  });
}

/** Why the agent's budget doesn't allow the call, or null. */
async function budgetProblem(agent: Db, prompt: string, now: Date, db: Db): Promise<string | null> {
  const { agentSpend } = await import("./agents-store");
  const { budgetBlockReason, budgetsOf, remainingBudget } = await import("./agents");
  const spend = await agentSpend(agent.id, now, db);
  const blocked = budgetBlockReason(budgetsOf(agent), spend);
  if (blocked) return blocked;
  const left = remainingBudget(budgetsOf(agent), spend).tokens;
  const needed = estimateRevisionTokens(prompt);
  return left !== null && left < needed
    ? `Rewriting it needs up to ${needed.toLocaleString("en-US")} tokens and only ${Math.max(0, Math.floor(left)).toLocaleString("en-US")} are left in the agent's budget.`
    : null;
}

async function runRevision(id: string, now: Date, call: RevisionCall, db: Db): Promise<boolean> {
  const claim = await db.proposalRevision.updateMany({ where: { id, status: "queued" }, data: { status: "running", startedAt: now } });
  if (claim.count !== 1) return false;
  const rev = await db.proposalRevision.findUnique({ where: { id }, include: { proposal: true } });
  const p = rev.proposal;
  const failWith = (error: string, usage: Record<string, unknown> = {}) => finishRevision(id, p.id, { status: "failed", error: error.slice(0, 500), ...usage }, {}, db);
  try {
    const agent = p.agentId ? await db.agent.findUnique({ where: { id: p.agentId } }) : null;
    const earlier: { feedback: string }[] = await db.proposalRevision.findMany({
      where: { proposalId: p.id, status: "completed" }, orderBy: { createdAt: "desc" }, take: 5, select: { feedback: true },
    });
    const plan = parseTaskPlan(p.taskPlan);
    const prompt = buildRevisionPrompt({
      proposal: p,
      repos: plan ? plan.repos.map((r) => r.alias) : p.repoAlias ? [p.repoAlias] : [],
      context: plan?.context ?? "",
      agent: agent ? { name: agent.name, goal: agent.goal, instructions: agent.instructions ?? "" } : null,
      earlier: earlier.map((e) => e.feedback).reverse(),
      feedback: rev.feedback,
    });
    const problem = agent ? await budgetProblem(agent, prompt, now, db) : null;
    if (problem) { await failWith(problem); return true; }

    const { cycleContext } = await import("./agent-telemetry-runtime");
    const r = agent
      ? await context.with(cycleContext({ agentId: agent.id, agentName: agent.name, cycleId: rev.id, kind: "cycle" }), () => call(prompt))
      : await call(prompt);
    if (!r) { await failWith("No AI model was available."); return true; }
    const usage = { model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cost: r.cost };
    const next = parseRevisionReply(r.text, p);
    if (!next) { await failWith("The model's answer couldn't be read.", usage); return true; }
    await finishRevision(id, p.id, { status: "completed", note: next.note, ...usage }, { title: next.title, description: next.description, rationale: next.rationale, size: next.size }, db);
  } catch (err) {
    await failWith(err instanceof Error ? err.message : String(err));
  }
  return true;
}

/** Worker: carries out queued rewrites and gives back proposals whose rewrite was interrupted. */
export async function proposalRevisionTick(now: Date = new Date(), deps: { call?: RevisionCall } = {}, db: Db = prisma): Promise<number> {
  const stale = await db.proposalRevision.findMany({ where: { status: "running", startedAt: { lt: new Date(now.getTime() - STALE_REVISION_MS) } }, select: { id: true, proposalId: true } });
  for (const s of stale) await finishRevision(s.id, s.proposalId, { status: "failed", error: "It was interrupted (worker restart)." }, {}, db);
  let done = 0;
  for (const q of await db.proposalRevision.findMany({ where: { status: "queued" }, orderBy: { createdAt: "asc" }, select: { id: true } })) {
    if (await runRevision(q.id, now, deps.call ?? defaultRevisionCall, db)) done++;
  }
  return done;
}

/** Each pending proposal's latest finished rewrite, as its Inbox item shows it. */
export async function latestRevisions(proposals: { id: string; title: string; description: string }[], db: Db = prisma): Promise<Map<string, InboxProposalRevision>> {
  const out = new Map<string, InboxProposalRevision>();
  if (!proposals.length) return out;
  const byId = new Map(proposals.map((p) => [p.id, p]));
  const rows = await db.proposalRevision.findMany({ where: { proposalId: { in: [...byId.keys()] }, finishedAt: { not: null } }, orderBy: { createdAt: "desc" } });
  for (const r of rows) {
    if (out.has(r.proposalId)) continue;
    out.set(r.proposalId, {
      feedback: r.feedback,
      note: r.note,
      error: r.status === "failed" ? r.error ?? "Unknown error." : null,
      finishedAt: r.finishedAt,
      diff: r.status === "failed" ? [] : revisionDiff({ title: r.beforeTitle, description: r.beforeDescription }, byId.get(r.proposalId)!),
    });
  }
  return out;
}
