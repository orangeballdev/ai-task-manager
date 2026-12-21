// The Inbox's DB half: loads every item that needs the user and carries out a decision through
// the same actions the task page, the Suggested page, /api/v1 and MCP use —
// decideTeamApproval (approve_team_stage), decideToolRequest (decide_tool_request), reviewTask /
// requestTaskChanges (review_task), sendTaskMessage (send_task_message) and acceptProposal /
// dismissProposal. Pure rules in src/lib/inbox.ts. Shared by /api/inbox (the page), the sidebar
// badge (loadShellData), the agent status (loadShellAgents, listAgents), /api/v1/inbox and the
// MCP tools list_inbox / get_inbox_item / decide_inbox_item.
import { prisma } from "./db";
import { agentAvatar } from "./agents";
import { needsUser } from "./shell";
import {
  filterInbox,
  inboxCounts,
  inboxSources,
  isInboxDecision,
  isInboxType,
  itemsForTask,
  parseInboxId,
  memoryNoteItem,
  proposalItem,
  ruleApprovalItem,
  type InboxTaskRow,
  voiceRuleItem,
  sortInbox,
  type InboxAgentRef,
  type InboxCounts,
  type InboxDecision,
  type InboxItem,
  type InboxKind,
  type InboxSource,
} from "./inbox";
import { decideApprovalRequest, decideTeamApproval, decideToolRequest, reviewTask, sendTaskMessage } from "./task-actions";
import { loadPendingApprovalRequests } from "./approval-rules-store";
import { APPROVAL_ACTION_META, isApprovalAction } from "./approval-rules";
import { acceptProposal, dismissProposal } from "./task-suggestions-store";
import { approveMemoryNote, discardMemoryNote, loadPendingMemoryNotes } from "./agent-memory-store";
import { estimateTokens } from "./agent-memory";
import { approveVoiceSuggestion, dismissVoiceSuggestion, loadPendingVoiceSuggestions } from "./voice-store";
import { VOICE_SOFT_LIMIT_CHARS, formatDiff, mergeVoiceRule, sentenceDiff } from "./voice";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type InboxResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): InboxResult<never> {
  return { ok: false, status, code, message };
}

export interface InboxContext {
  /** The signed-in account (owner of a task an accepted proposal creates). */
  userId?: string | null;
  /** How the decision is labelled in task notes ("Inbox", "MCP · laptop"). */
  via?: string;
}

/**
 * One source of Inbox items. `load` returns its open items (given the agents for avatars);
 * `decide` carries out a decision on one of them. To add agent questions or rule approval
 * requests, add a provider to PROVIDERS — the page, badge, agent status, REST and MCP follow.
 */
export interface InboxProvider {
  kinds: readonly InboxKind[];
  load(agentRef: (id: string | null) => InboxAgentRef | null, db: Db): Promise<InboxItem[]>;
  decide(kind: InboxKind, ref: string, decision: InboxDecision, feedback: string | null, ctx: InboxContext): Promise<InboxResult<string>>;
}

const TASK_SELECT = {
  id: true,
  title: true,
  workload: true,
  status: true,
  reviewStatus: true,
  prSummary: true,
  prUrl: true,
  prUrls: true,
  scheduledFor: true,
  isEnabled: true,
  fileReviews: true,
  teamProgress: true,
  toolRequest: true,
  agentId: true,
  updatedAt: true,
  repos: { select: { alias: true } },
} as const;

/** Unwraps an action result into the message the UI shows. */
function done<T>(r: { ok: true; value: T } | { ok: false; status: number; code: string; message: string }, message: string | ((v: T) => string)): InboxResult<string> {
  if (!r.ok) return fail(r.status, r.code, r.message);
  return { ok: true, value: typeof message === "string" ? message : message(r.value) };
}

async function reply(taskId: string, feedback: string | null): Promise<InboxResult<string>> {
  if (!feedback) return fail(400, "invalid_request", "Write a reply first.");
  return done(await sendTaskMessage(taskId, feedback), (v) =>
    v.mode === "sent" ? "Sent to the running agent." : v.mode === "queued" ? "Added to the task's instructions for when it continues." : "Sent — the task runs again with your message.");
}

const taskProvider: InboxProvider = {
  kinds: ["team_stage", "tool_request", "review"],
  async load(agentRef, db) {
    const rows = await db.task.findMany({
      where: {
        isRecurringTemplate: false,
        OR: [
          { status: "awaiting_approval" },
          // `not: "done"` alone would drop NULL rows (SQL NULL semantics), so NULL is listed explicitly.
          { status: { in: ["completed", "no_changes"] }, OR: [{ reviewStatus: null }, { reviewStatus: { not: "done" } }] },
        ],
      },
      select: TASK_SELECT,
      orderBy: { updatedAt: "desc" },
      take: 500,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return rows.filter((r: any) => needsUser(r)).flatMap((r: any) => itemsForTask(r, agentRef(r.agentId)));
  },
  async decide(kind, ref, decision, feedback, ctx) {
    if (decision === "reply") return reply(ref, feedback);
    if (kind === "team_stage") {
      return done(await decideTeamApproval(ref, decision === "approve" ? "approve" : "revise", feedback), (v) =>
        v.decision === "approve" ? `Approved “${v.stage}” — the team carries on.` : `“${v.stage}” runs again with your feedback.`);
    }
    if (kind === "tool_request") {
      return done(await decideToolRequest(ref, decision === "approve" ? "approve" : "deny", feedback), (v) =>
        v.status === "installing" ? "Approved — downloading now; the task carries on once it's installed." : "Declined — the task carries on without it.");
    }
    return done(await reviewTask(ref, decision === "approve" ? "approve" : "request_changes", feedback, ctx.via ?? "Inbox"), () =>
      decision === "approve" ? "Marked done." : "Changes requested — the task runs again.");
  },
};

const proposalProvider: InboxProvider = {
  kinds: ["proposal"],
  async load(agentRef, db) {
    // Agent proposals only; repo-scan proposals keep their own Suggested page.
    const rows = await db.taskProposal.findMany({ where: { status: "pending", agentId: { not: null } }, orderBy: { createdAt: "desc" }, take: 200 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return rows.map((p: any) => proposalItem(p, agentRef(p.agentId)));
  },
  async decide(_kind, ref, decision, feedback, ctx) {
    if (decision === "reply") return fail(400, "invalid_request", "A proposal can't be replied to — dismiss it with a reason instead.");
    if (decision === "approve") {
      return done(await acceptProposal(ref, {}, ctx.userId ?? null), "Accepted — it's in the backlog as a task.");
    }
    return done(await dismissProposal(ref, { reason: feedback ?? undefined }), "Dismissed.");
  },
};

const memoryNoteProvider: InboxProvider = {
  kinds: ["memory_note"],
  async load(agentRef, db) {
    const rows = await loadPendingMemoryNotes(db);
    return rows.map((n) => memoryNoteItem(n, agentRef(n.agentId), estimateTokens(n.text)));
  },
  async decide(_kind, ref, decision) {
    if (decision === "reply") return fail(400, "invalid_request", "A memory note can't be replied to — edit it on the agent's Memory tab.");
    if (decision === "approve") return done(await approveMemoryNote(ref), "Saved to the agent's memory.");
    return done(await discardMemoryNote(ref), "Discarded — the agent won't remember it.");
  },
};

const voiceRuleProvider: InboxProvider = {
  kinds: ["voice_rule"],
  async load(_agentRef, db) {
    const { suggestions, content, taskTitles } = await loadPendingVoiceSuggestions(db);
    return suggestions.map((s) => voiceRuleItem({
      id: s.id,
      origin: s.origin,
      rule: s.rule,
      reason: s.reason,
      taskId: s.taskId,
      taskTitle: s.taskId ? taskTitles.get(s.taskId) ?? null : null,
      evidence: s.before !== null && s.after !== null ? formatDiff(sentenceDiff(s.before, s.after), 20) : s.feedback,
      charsAfter: mergeVoiceRule(content, s.rule).length,
      limit: VOICE_SOFT_LIMIT_CHARS,
      createdAt: s.createdAt,
    }));
  },
  async decide(_kind, ref, decision, feedback) {
    if (decision === "reply") return fail(400, "invalid_request", "Reword the rule in the box and press Save rule instead.");
    if (decision === "approve") {
      const r = await approveVoiceSuggestion(ref, feedback);
      if (!r.ok) return fail(r.status, r.status === 404 ? "not_found" : r.status === 409 ? "conflict" : "invalid_request", r.error);
      return { ok: true, value: `Saved to your Voice skill (v${r.value.version}).${r.value.size.warning ? " It's now over the ~1 page limit — tidy it on Skills → Voice." : ""}` };
    }
    const r = await dismissVoiceSuggestion(ref);
    if (!r.ok) return fail(r.status, r.status === 404 ? "not_found" : "conflict", r.error);
    return { ok: true, value: "Dismissed — your Voice skill is unchanged." };
  },
};

// Approval requests raised by approval rules (src/lib/approval-rules.ts) while their task waits.
const ruleApprovalProvider: InboxProvider = {
  kinds: ["rule_approval"],
  async load(agentRef, db) {
    const rows = await loadPendingApprovalRequests(db);
    return rows.map(({ request: r, task }) => ruleApprovalItem(
      {
        id: r.id,
        action: r.action,
        actionLabel: isApprovalAction(r.action) ? APPROVAL_ACTION_META[r.action].label : r.action,
        phase: r.phase,
        title: r.title,
        details: r.details,
        reason: r.reason,
        onReject: isApprovalAction(r.action) ? APPROVAL_ACTION_META[r.action].onReject : "The task goes back to the agent with your reason.",
        requestedAt: r.requestedAt,
      },
      task as unknown as InboxTaskRow | null,
      agentRef(r.agentId),
    ));
  },
  async decide(_kind, ref, decision, feedback, ctx) {
    if (decision === "reply") {
      const req = await prisma.approvalRequest.findUnique({ where: { id: ref }, select: { taskId: true } });
      if (!req) return fail(404, "not_found", `No approval request found with id '${ref}'.`);
      return reply(req.taskId, feedback);
    }
    if (decision === "reject" && !feedback) return fail(400, "invalid_request", "Say why you're rejecting it — the agent gets your reason.");
    return done(await decideApprovalRequest(ref, decision, feedback, { userId: ctx.userId ?? null, via: ctx.via ?? "Inbox" }), (v) =>
      v.outcome === "cancelled" ? "Rejected — the task is cancelled."
        : v.outcome === "waiting" ? `${decision === "approve" ? "Approved" : "Rejected"} — the task still waits on another approval.`
        : decision === "approve" ? "Approved — the task carries on." : "Rejected — the task goes back to the agent with your reason.");
  },
};

// Extension point with no producer yet: agent questions ("Refund outside the policy?"). The kind
// exists in INBOX_KINDS so ids, filters and the UI already handle it; a provider added here
// supplies the rows and the decision.
const PROVIDERS: InboxProvider[] = [taskProvider, ruleApprovalProvider, proposalProvider, memoryNoteProvider, voiceRuleProvider];

function providerFor(kind: InboxKind): InboxProvider | null {
  return PROVIDERS.find((p) => p.kinds.includes(kind)) ?? null;
}

async function agentRefs(db: Db): Promise<(id: string | null) => InboxAgentRef | null> {
  const agents: { id: string; name: string }[] = await db.agent.findMany({ select: { id: true, name: true } }).catch(() => []);
  const map = new Map(agents.map((a) => [a.id, { id: a.id, name: a.name, href: `/agents/${a.id}`, ...agentAvatar(a.id, a.name) }]));
  return (id) => (id ? map.get(id) ?? null : null);
}

/** Every open item, newest first. */
export async function loadInboxItems(db: Db = prisma): Promise<InboxItem[]> {
  const ref = await agentRefs(db);
  const lists = await Promise.all(PROVIDERS.map((p) => p.load(ref, db).catch((err: unknown) => {
    console.error("Inbox provider failed (its items are left out):", err);
    return [] as InboxItem[];
  })));
  return sortInbox(lists.flat());
}

export interface InboxListing {
  items: InboxItem[];
  /** Every open item that needs the user (the sidebar badge) — same as counts.all. */
  needsYou: number;
  /** Counts over every open item (not just the filtered ones) — the chips and the badge. */
  counts: InboxCounts;
  sources: InboxSource[];
  /** Items before `limit` was applied. */
  total: number;
}

/** list_inbox / GET /api/inbox / GET /api/v1/inbox: optional type, agent (id or "tasks"), task (id), status ("open") and limit. */
export async function listInbox(
  input: { type?: unknown; agent?: unknown; task?: unknown; status?: unknown; limit?: unknown } = {},
  db: Db = prisma,
): Promise<InboxResult<InboxListing>> {
  // Only open items are listed — a decided item leaves the Inbox (its record stays on the task / agent).
  if (input.status !== undefined && input.status !== null && input.status !== "" && input.status !== "open") {
    return fail(400, "invalid_request", "'status' must be \"open\" — decided items leave the Inbox.");
  }
  const task = typeof input.task === "string" && input.task.trim() ? input.task.trim() : null;
  const type = input.type === undefined || input.type === null || input.type === "" || input.type === "all" ? null : input.type;
  if (type !== null && !isInboxType(type)) return fail(400, "invalid_request", "'type' must be one of: approval, proposal, review, question.");
  const agent = typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : null;
  let limit = 200;
  if (input.limit !== undefined && input.limit !== null && input.limit !== "") {
    const n = Number(input.limit);
    if (!Number.isInteger(n) || n < 1 || n > 500) return fail(400, "invalid_request", "'limit' must be a whole number from 1 to 500.");
    limit = n;
  }
  const all = await loadInboxItems(db);
  const shown = filterInbox(all, { type, source: agent }).filter((it) => !task || it.task?.id === task);
  const counts = inboxCounts(all);
  return { ok: true, value: { items: shown.slice(0, limit), needsYou: counts.all, counts, sources: inboxSources(all), total: shown.length } };
}

/** Which decisions need feedback, from an item's actions ("reply" is null when it can't be replied to). */
export function feedbackRequirements(item: InboxItem): Record<InboxDecision, "none" | "optional" | "required" | null> {
  return {
    approve: item.actions.primary.feedback,
    reject: item.actions.secondary.feedback,
    reply: item.actions.reply ? item.actions.reply.feedback : null,
  };
}

export interface InboxItemDetail {
  item: InboxItem;
  /** Whether any decision requires feedback, and which. */
  feedbackRequired: boolean;
  feedback: Record<InboxDecision, "none" | "optional" | "required" | null>;
  /** The decisions decide_inbox_item accepts for this item. */
  decisions: InboxDecision[];
}

/** get_inbox_item / GET /api/v1/inbox/{id}: one open item in full (body, preview, agent/task, actions). */
export async function getInboxItem(id: unknown, db: Db = prisma): Promise<InboxResult<InboxItemDetail>> {
  const parsed = parseInboxId(id);
  if (!parsed) return fail(400, "invalid_request", "'id' must be an inbox item id such as \"review:<taskId>\" (from list_inbox).");
  const key = `${parsed.kind}:${parsed.ref}`;
  const item = (await loadInboxItems(db)).find((it) => it.id === key);
  if (!item) return fail(404, "not_found", `No open Inbox item '${key}' — it may have been decided already.`);
  const feedback = feedbackRequirements(item);
  return {
    ok: true,
    value: {
      item,
      feedbackRequired: Object.values(feedback).includes("required"),
      feedback,
      decisions: (Object.keys(feedback) as InboxDecision[]).filter((d) => feedback[d] !== null),
    },
  };
}

/**
 * What an item is about, for the self-approval guard (src/lib/mcp/self-approval.ts): the task it
 * concerns and the agent that produced it. Looked up directly so it works for any id, open or not.
 */
export async function inboxItemSubject(id: unknown, db: Db = prisma): Promise<{ taskId: string | null; agentId: string | null }> {
  const parsed = parseInboxId(id);
  if (!parsed) return { taskId: null, agentId: null };
  const { kind, ref } = parsed;
  if (kind === "team_stage" || kind === "tool_request" || kind === "review") {
    const t = await db.task.findUnique({ where: { id: ref }, select: { agentId: true } });
    return { taskId: ref, agentId: t?.agentId ?? null };
  }
  if (kind === "rule_approval") {
    const r = await db.approvalRequest.findUnique({ where: { id: ref }, select: { taskId: true, agentId: true } });
    return { taskId: r?.taskId ?? null, agentId: r?.agentId ?? null };
  }
  if (kind === "proposal") {
    const p = await db.taskProposal.findUnique({ where: { id: ref }, select: { agentId: true } });
    return { taskId: null, agentId: p?.agentId ?? null };
  }
  if (kind === "memory_note") {
    const n = await db.agentMemoryNote.findUnique({ where: { id: ref }, select: { agentId: true, cycleId: true } });
    const cycle = n?.cycleId ? await db.agentCycle.findUnique({ where: { id: n.cycleId }, select: { taskId: true } }) : null;
    return { taskId: cycle?.taskId ?? null, agentId: n?.agentId ?? null };
  }
  if (kind === "voice_rule") {
    const v = await db.voiceSuggestion.findUnique({ where: { id: ref }, select: { taskId: true } });
    return { taskId: v?.taskId ?? null, agentId: null };
  }
  return { taskId: null, agentId: null };
}

/** How many open items there are (the sidebar's Inbox badge). */
export async function countInbox(db: Db = prisma): Promise<number> {
  return (await loadInboxItems(db)).length;
}

/**
 * Carry out a decision on one item: `approve` (the item's primary action — Approve, Retry,
 * Mark done, Accept), `reject` (Request changes, Decline, Dismiss) or `reply` (a message to the
 * task's agent). `feedback` is the notes / reason / reply text; some actions require it.
 */
export async function decideInboxItem(
  input: { id?: unknown; decision?: unknown; feedback?: unknown },
  ctx: InboxContext = {},
): Promise<InboxResult<{ id: string; decision: InboxDecision; message: string }>> {
  const parsed = parseInboxId(input.id);
  if (!parsed) return fail(400, "invalid_request", "'id' must be an inbox item id such as \"review:<taskId>\" (from list_inbox).");
  if (!isInboxDecision(input.decision)) return fail(400, "invalid_request", "'decision' must be one of: approve, reject, reply.");
  if (input.feedback !== undefined && input.feedback !== null && typeof input.feedback !== "string") {
    return fail(400, "invalid_request", "'feedback' must be a string.");
  }
  const feedback = typeof input.feedback === "string" ? input.feedback.trim().slice(0, 20_000) || null : null;
  const provider = providerFor(parsed.kind);
  if (!provider) return fail(501, "not_supported", `Inbox items of kind '${parsed.kind}' can't be decided here yet.`);
  const r = await provider.decide(parsed.kind, parsed.ref, input.decision, feedback, ctx);
  if (!r.ok) return r;
  return { ok: true, value: { id: `${parsed.kind}:${parsed.ref}`, decision: input.decision, message: r.value } };
}
