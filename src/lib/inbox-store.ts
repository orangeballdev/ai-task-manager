// The Inbox's DB half: loads every item that needs the user and carries out a decision through
// the same actions the task page, /api/v1 and MCP use —
// decideTeamApproval (approve_team_stage), decideToolRequest (decide_tool_request), reviewTask /
// requestTaskChanges (review_task), sendTaskMessage (send_task_message) and acceptProposal /
// dismissProposal — and, for the caller's assistant-chat actions (chat_action), the chat card's
// own decision path (src/lib/chat-action-decisions.ts). Pure rules in src/lib/inbox.ts. Shared
// by /api/inbox (the page), the sidebar badge (loadShellData), the agent status
// (loadShellAgents, listAgents), /api/v1/inbox and the MCP tools list_inbox / get_inbox_item /
// decide_inbox_item.
//
// An agent's proposals and memory notes come from providers here too, but wait on the agent's
// page (placeOf in src/lib/inbox.ts): loadInboxItems leaves them out unless asked (`agentItems`),
// and their ids can still be read, decided and marked read.
//
// An agent's updates (agent_update) are information: listed and counted as unread, but left out of
// every "needs you" number.
//
// Most items are global; chat actions and read state are per user. Callers that show the
// Inbox to someone pass an InboxViewer ({ userId }, null while sign-in is off); without one
// (the agent status) chat actions are left out and nothing is marked read.
import { prisma } from "./db";
import { agentAvatar, parseStoredActions } from "./agents";
import { needsUser } from "./shell";
import {
  agentApprovals,
  agentInboxItems,
  agentUpdateItem,
  applyReadState,
  chatActionItem,
  chatActionTargets,
  filterInbox,
  hasActiveFilter,
  inboxItemVersion,
  inboxRepos,
  inboxWorkloads,
  singleWorkload,
  unreadCount,
  inboxCounts,
  inboxSources,
  isInboxDecision,
  isInInbox,
  isInboxType,
  INBOX_TYPES,
  itemsForTask,
  parseInboxId,
  memoryNoteItem,
  needsDecision,
  needsYouTotal,
  agentSuggestionItem,
  proposalItem,
  ruleApprovalItem,
  runFlagItem,
  type InboxTaskRow,
  voiceRuleItem,
  sortInbox,
  taskResult,
  withTaskResults,
  RESULT_FULL_LIMIT,
  RESULT_PREVIEW_LIMIT,
  type InboxTaskResult,
  type InboxAgentRef,
  type InboxCounts,
  type InboxDecision,
  type InboxItem,
  type InboxKind,
  type InboxSource,
} from "./inbox";
import { decideApprovalRequest, decideTeamApproval, decideToolRequest, resolveRunFlag, reviewTask, sendTaskMessage } from "./task-actions";
import { loadOpenRunFlags } from "./run-flags-store";
import { loadPendingApprovalRequests } from "./approval-rules-store";
import { alwaysAllowTarget, APPROVAL_ACTION_META, isApprovalAction, parsePayload } from "./approval-rules";
import { acceptProposal, dismissProposal, proposalBranches } from "./task-suggestions-store";
import { latestRevisions, requestProposalChanges } from "./proposal-revision-store";
import { approveMemoryNote, discardMemoryNote, loadPendingMemoryNotes } from "./agent-memory-store";
import { estimateTokens } from "./agent-memory";
import { decideSuggestion, loadPendingSuggestions } from "./agent-self-review-store";
import { formatLineDiff, lineDiff } from "./agent-self-review";
import { approveVoiceSuggestion, dismissVoiceSuggestion, loadPendingVoiceSuggestions } from "./voice-store";
import { VOICE_SOFT_LIMIT_CHARS, formatDiff, mergeVoiceRule, sentenceDiff } from "./voice";
import { loadPendingChatActions } from "./assistant-store";
import { userPreferenceKey } from "./user-preferences";
import { getEnabledPlugins } from "./workload-settings";
import { RUN_START_WHERE } from "./run-history";
import { displayChangesSummary } from "./changes-summary";
import { parsePRUrls } from "./git-urls";
import { WORKLOAD_PLUGINS, enabledWorkloads } from "@/plugins/registry";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type InboxResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): InboxResult<never> {
  return { ok: false, status, code, message };
}

/** Who the Inbox is shown to: their chat actions and read marks. `userId` null = sign-in off. */
export interface InboxViewer {
  userId: string | null;
}

export interface InboxContext {
  /** The signed-in account (owner of a task an accepted proposal creates; owner of a chat action). */
  userId?: string | null;
  /** How the decision is labelled in task notes ("Inbox", "MCP · laptop"). */
  via?: string;
  /** rule_approval only: also allow the tool from now on (ApprovalDecisionContext.alwaysAllow). */
  alwaysAllow?: boolean;
}

/**
 * One source of Inbox items. `load` returns its open items (given the agents for avatars);
 * `decide` carries out a decision on one of them. To add agent questions or rule approval
 * requests, add a provider to PROVIDERS — the page, badge, agent status, REST and MCP follow.
 */
export interface InboxProvider {
  kinds: readonly InboxKind[];
  load(agentRef: (id: string | null) => InboxAgentRef | null, db: Db, viewer: InboxViewer | null): Promise<InboxItem[]>;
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
    v.mode === "sent" ? "Sent to the running agent." : v.mode === "queued" ? "Added to the task's instructions for when it continues." : "Sent. The task runs again with your message.");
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
        v.decision === "approve" ? `Approved “${v.stage}”. The team carries on.` : `“${v.stage}” runs again with your feedback.`);
    }
    if (kind === "tool_request") {
      return done(await decideToolRequest(ref, decision === "approve" ? "approve" : "deny", feedback), (v) =>
        v.status === "installing" ? "Approved. Downloading now; the task carries on once it's installed." : "Declined. The task carries on without it.");
    }
    return done(await reviewTask(ref, decision === "approve" ? "approve" : "request_changes", feedback, ctx.via ?? "Inbox"), () =>
      decision === "approve" ? "Marked done." : "Changes requested. The task runs again.");
  },
};

const proposalProvider: InboxProvider = {
  kinds: ["proposal"],
  async load(agentRef, db) {
    // Agents' proposals, plus any left by the removed per-repo scans (no agentId).
    const rows = await db.taskProposal.findMany({ where: { status: "pending" }, orderBy: { createdAt: "desc" }, take: 200 });
    const revisions = await latestRevisions(rows, db);
    const branches = await proposalBranches(rows, db);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return rows.map((p: any) => proposalItem(p, agentRef(p.agentId), revisions.get(p.id) ?? null, branches.get(p.id) ?? null));
  },
  async decide(_kind, ref, decision, feedback, ctx) {
    if (decision === "reply") {
      return done(await requestProposalChanges(ref, { feedback }), "Changes requested. The revised proposal comes back here for you to check.");
    }
    if (decision === "approve") {
      // Approving is the go-ahead: the task is enabled and queued straight away.
      return done(await acceptProposal(ref, { start: true }, ctx.userId ?? null), "Approved. The task is queued.");
    }
    return done(await dismissProposal(ref, { reason: feedback ?? undefined }), "Dismissed.");
  },
};

const memoryNoteProvider: InboxProvider = {
  kinds: ["memory_note"],
  async load(agentRef, db) {
    const rows = await loadPendingMemoryNotes(db);
    // Workload / repos from the task of the cycle that proposed the note.
    const cycleIds = [...new Set(rows.map((n) => n.cycleId).filter(Boolean))] as string[];
    const cycles: { id: string; taskId: string | null }[] = cycleIds.length ? await db.agentCycle.findMany({ where: { id: { in: cycleIds } }, select: { id: true, taskId: true } }).catch(() => []) : [];
    const cycleTask = new Map(cycles.map((c) => [c.id, c.taskId]));
    const facets = await taskFacetMap(db, cycles.map((c) => c.taskId));
    return rows.map((n) => {
      const item = memoryNoteItem(n, agentRef(n.agentId), estimateTokens(n.text));
      const f = facets.get(cycleTask.get(n.cycleId) ?? "");
      return f ? { ...item, ...f } : item;
    });
  },
  async decide(_kind, ref, decision) {
    if (decision === "reply") return fail(400, "invalid_request", "A memory note can't be replied to. Edit it on the agent's Memory tab.");
    if (decision === "approve") return done(await approveMemoryNote(ref), "Saved to the agent's memory.");
    return done(await discardMemoryNote(ref), "Discarded. The agent won't remember it.");
  },
};

// Changes an agent's weekly self-review proposes to its own instructions / learned notes.
const agentSuggestionProvider: InboxProvider = {
  kinds: ["agent_suggestion"],
  async load(agentRef, db) {
    const rows = await loadPendingSuggestions(db);
    return rows.map((s) => {
      const full = s.kind === "instructions" ? lineDiff(s.beforeText ?? "", s.afterText ?? "") : null;
      // Only the changed lines with one line of context, so a long text stays readable.
      const shown = full ? formatLineDiff(full, 1, 80).split("\n").map((l) => (l === "…" ? { op: " " as const, text: "…" } : { op: (l[0] === "+" || l[0] === "-" ? l[0] : " ") as " " | "+" | "-", text: l.slice(2) })) : null;
      const noteChanges = s.noteOps
        ? [
          ...s.noteOps.edit.map((e) => `Reword “${(s.noteSnapshot?.[e.id] ?? e.id).slice(0, 80)}” → “${e.text}”`),
          ...s.noteOps.remove.map((id) => `Remove “${(s.noteSnapshot?.[id] ?? id).slice(0, 120)}”`),
        ]
        : [];
      return agentSuggestionItem({
        id: s.id, agentId: s.agentId, kind: s.kind, title: s.title, explanation: s.explanation, evidence: s.evidence,
        diff: shown, noteChanges, weakensRestriction: s.weakensRestriction, createdAt: s.createdAt,
      }, agentRef(s.agentId));
    });
  },
  async decide(_kind, ref, decision, feedback, ctx) {
    if (decision === "reply") return fail(400, "invalid_request", "A suggestion can't be replied to. Reject it with a reason, or edit it on the agent's Self-review tab.");
    const r = await decideSuggestion(ref, decision === "approve" ? { decision: "approve" } : { decision: "reject", reason: feedback ?? undefined }, ctx.userId ?? `inbox${ctx.via ? ` (${ctx.via})` : ""}`);
    if (!r.ok) return fail(r.status, r.code, r.message);
    return { ok: true, value: decision === "approve" ? (r.value.kind === "instructions" ? "Applied. The agent's instructions are updated (a new version was saved)." : "Applied. The agent's learned notes are updated.") : "Rejected. The agent won't propose it again without new evidence." };
  },
};

const voiceRuleProvider: InboxProvider = {
  kinds: ["voice_rule"],
  async load(_agentRef, db) {
    const { suggestions, content, taskTitles } = await loadPendingVoiceSuggestions(db);
    const facets = await taskFacetMap(db, suggestions.map((s) => s.taskId));
    return suggestions.map((s) => withFacets(voiceRuleItem({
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
    }), facets.get(s.taskId ?? "")));
  },
  async decide(_kind, ref, decision, feedback) {
    if (decision === "reply") return fail(400, "invalid_request", "Reword the rule in the box and press Save rule instead.");
    if (decision === "approve") {
      const r = await approveVoiceSuggestion(ref, feedback);
      if (!r.ok) return fail(r.status, r.status === 404 ? "not_found" : r.status === 409 ? "conflict" : "invalid_request", r.error);
      return { ok: true, value: `Saved to your Voice skill (v${r.value.version}).${r.value.size.warning ? " It's now over the ~1 page limit. Tidy it on Skills → Voice." : ""}` };
    }
    const r = await dismissVoiceSuggestion(ref);
    if (!r.ok) return fail(r.status, r.status === 404 ? "not_found" : "conflict", r.error);
    return { ok: true, value: "Dismissed. Your Voice skill is unchanged." };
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
        alwaysAllow: alwaysAllowTarget(r),
        payload: typeof r.payload === "string" ? parsePayload(r.payload) : r.payload,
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
    if (decision === "reject" && !feedback) return fail(400, "invalid_request", "Say why you're rejecting it. The agent gets your reason.");
    return done(await decideApprovalRequest(ref, decision, feedback, { userId: ctx.userId ?? null, via: ctx.via ?? "Inbox", alwaysAllow: ctx.alwaysAllow }), (v) =>
      v.outcome === "cancelled" ? "Rejected. The task is cancelled."
        : v.outcome === "waiting" ? `${decision === "approve" ? "Approved" : "Rejected"}. The task still waits on another approval.`
        : decision === "approve" ? "Approved. The task carries on." : "Rejected. The task goes back to the agent with your reason.");
  },
};

// The viewer's assistant-chat actions waiting for Approve / Reject. Deciding goes through the chat
// card's own path (claim → run → result posted into the conversation → the assistant reports),
// so the chat and the Inbox stay in step and an action can only be decided once.
const chatActionProvider: InboxProvider = {
  kinds: ["chat_action"],
  async load(_agentRef, db, viewer) {
    if (!viewer) return [];
    const rows = await loadPendingChatActions(viewer.userId);
    const targets = rows.map((r) => chatActionTargets(r.toolName, r.input));
    const facets = await taskFacetMap(db, targets.flatMap((t) => t.taskIds));
    return rows.map((r, i) => {
      const t = targets[i];
      const fromTasks = t.taskIds.map((id) => facets.get(id)).filter((f): f is TaskFacet => !!f);
      const repos = [...new Set([...t.repos, ...fromTasks.flatMap((f) => f.repos)])];
      const workload = singleWorkload([...t.workloads, ...fromTasks.map((f) => f.workload)]) ?? (repos.length ? "coding" : null);
      return chatActionItem(r, { workload, repos });
    });
  },
  async decide(_kind, ref, decision, _feedback, ctx) {
    if (decision === "reply") return fail(400, "invalid_request", "A chat action can't be replied to here. Reply in its conversation, or approve / reject it.");
    // Loaded lazily: it pulls in the assistant runtime, whose tools (MCP_TOOLS) import this module.
    const { decideChatActionNow } = await import("./chat-action-decisions");
    const r = await decideChatActionNow(ref, decision, { userId: ctx.userId ?? null });
    if (!r.ok) return fail(r.status, r.code, r.message);
    return { ok: true, value: r.value.message };
  },
};

// Runs that flagged their result for the user (.needs-attention.json — src/lib/run-flags.ts).
// Open until marked dealt with or dismissed; neither does anything else. Reply sends the task a
// follow-up: it runs again, which closes the flag (settleEarlierRunFlags()).
const runFlagProvider: InboxProvider = {
  kinds: ["run_flag"],
  async load(agentRef, db) {
    const flags = await loadOpenRunFlags(db);
    if (!flags.length) return [];
    const tasks: InboxTaskRow[] = await db.task.findMany({ where: { id: { in: [...new Set(flags.map((f) => f.taskId))] } }, select: TASK_SELECT });
    const byId = new Map(tasks.map((t) => [t.id, t]));
    return flags.map((f) => {
      const task = byId.get(f.taskId) ?? null;
      return runFlagItem(f, task, agentRef(task?.agentId ?? null));
    });
  },
  async decide(_kind, ref, decision, feedback, ctx) {
    if (decision === "reply") {
      const flag = await prisma.runFlag.findUnique({ where: { id: ref }, select: { taskId: true, status: true } });
      if (!flag) return fail(404, "not_found", `No flagged run found with id '${ref}'.`);
      return reply(flag.taskId, feedback);
    }
    return done(await resolveRunFlag(ref, decision === "approve" ? "dealt_with" : "dismissed", { via: ctx.via ?? "Inbox", note: feedback }), () =>
      decision === "approve" ? "Marked as dealt with." : "Dismissed.");
  },
};

// What an agent's latest cycle had to report (AgentCycle.update — src/lib/agent-updates.ts), one
// per agent: the newest it hasn't had dismissed. The earlier ones stay in the cycle history.
const agentUpdateProvider: InboxProvider = {
  kinds: ["agent_update"],
  async load(agentRef, db) {
    const agents: { id: string; status: string }[] = await db.agent.findMany({ select: { id: true, status: true } });
    const items = await Promise.all(agents.map(async (a) => {
      const agent = agentRef(a.id);
      const c = await db.agentCycle.findFirst({
        // "Blocked" is only true until the agent is set going again.
        where: { agentId: a.id, update: { not: null }, updateDismissedAt: null, finishedAt: { not: null }, ...(a.status === "blocked" ? {} : { updateKind: { not: "blocked" } }) },
        orderBy: { finishedAt: "desc" },
        select: { id: true, update: true, updateKind: true, finishedAt: true, actions: true },
      });
      if (!c || !agent) return null;
      const types = new Set(parseStoredActions(c.actions).map((x) => x.type));
      return agentUpdateItem({ id: c.id, update: c.update, updateKind: c.updateKind, finishedAt: c.finishedAt, hasProposals: types.has("proposal"), hasNotes: types.has("memory") }, agent);
    }));
    return items.filter((it) => it !== null);
  },
  async decide(_kind, ref, decision) {
    if (decision !== "reject") return fail(400, "invalid_request", "An update needs no decision. Use \"reject\" to dismiss it.");
    const c = await prisma.agentCycle.findUnique({ where: { id: ref }, select: { agentId: true, update: true, finishedAt: true } });
    if (!c?.update || !c.finishedAt) return fail(404, "not_found", `No agent update found with id '${ref}'.`);
    // The ones it replaced go with it, or dismissing one would bring back the one before.
    await prisma.agentCycle.updateMany({ where: { agentId: c.agentId, update: { not: null }, updateDismissedAt: null, finishedAt: { lte: c.finishedAt } }, data: { updateDismissedAt: new Date() } });
    return { ok: true, value: "Dismissed." };
  },
};

// Extension point with no producer yet: agent questions ("Refund outside the policy?"). The kind
// exists in INBOX_KINDS so ids, filters and the UI already handle it; a provider added here
// supplies the rows and the decision.
const PROVIDERS: InboxProvider[] = [taskProvider, runFlagProvider, agentUpdateProvider, ruleApprovalProvider, proposalProvider, memoryNoteProvider, agentSuggestionProvider, voiceRuleProvider, chatActionProvider];

interface TaskFacet {
  workload: string;
  repos: string[];
}

/** Workload + repo aliases of tasks by id (items whose builder only knows a task id). */
async function taskFacetMap(db: Db, ids: (string | null | undefined)[]): Promise<Map<string, TaskFacet>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const rows: { id: string; workload: string | null; repos: { alias: string }[] }[] = await db.task
    .findMany({ where: { id: { in: want } }, select: { id: true, workload: true, repos: { select: { alias: true } } } })
    .catch(() => []);
  return new Map(rows.map((r) => [r.id, { workload: r.workload || "coding", repos: [...new Set(r.repos.map((x) => x.alias))] }]));
}

function withFacets(item: InboxItem, f: TaskFacet | undefined): InboxItem {
  return f ? { ...item, workload: f.workload, repos: f.repos } : item;
}

function providerFor(kind: InboxKind): InboxProvider | null {
  return PROVIDERS.find((p) => p.kinds.includes(kind)) ?? null;
}

async function agentRefs(db: Db): Promise<(id: string | null) => InboxAgentRef | null> {
  const agents: { id: string; name: string }[] = await db.agent.findMany({ select: { id: true, name: true } }).catch(() => []);
  const map = new Map(agents.map((a) => [a.id, { id: a.id, name: a.name, href: `/agents/${a.id}`, ...agentAvatar(a.id, a.name) }]));
  return (id) => (id ? map.get(id) ?? null : null);
}

/**
 * Every open item, in the Inbox's order (sortInbox). With a viewer: plus their chat actions, and each item's
 * `read` flag from their read marks. Without one (the agent status), neither.
 *
 * Finished tasks to review are left out: they wait in the In Review column and hold nothing up.
 * `reviews: true` adds them (list_inbox type "review", one read by id, an agent's review count).
 *
 * So are the items that wait on an agent's page instead: its proposals and memory notes
 * (placeOf). `agentItems: true` adds them (the Approvals tab, the agent status, one read by id).
 * Filter with isInInbox before counting anything as the Inbox.
 */
export async function loadInboxItems(db: Db = prisma, viewer: InboxViewer | null = null, opts: { reviews?: boolean; agentItems?: boolean } = {}): Promise<InboxItem[]> {
  const ref = await agentRefs(db);
  const lists = await Promise.all(PROVIDERS.map((p) => p.load(ref, db, viewer).catch((err: unknown) => {
    console.error("Inbox provider failed (its items are left out):", err);
    return [] as InboxItem[];
  })));
  const items = sortInbox(lists.flat().filter((it) => (opts.reviews || it.type !== "review") && (opts.agentItems || isInInbox(it))));
  if (!viewer) return items;
  return applyReadState(items, await loadReadMarks(db, viewer, items.map((it) => it.id)));
}

// ---------------------------------------------------------------------------------------
// Task results (listInbox: a preview per item; getInboxItem / GET /api/inbox/item: in full)
// ---------------------------------------------------------------------------------------

/**
 * Each task's result, as the task page's Result tab has it: the latest run's last agent message
 * (only lines after that run's start, so an earlier run's answer isn't passed off as this
 * one's), else the changes / PR summary. Not part of loadInboxItems — the sidebar badge loads
 * that on every page, and this costs a couple of indexed queries per task.
 */
export async function loadTaskResults(db: Db, taskIds: (string | null | undefined)[], limit: number): Promise<Map<string, InboxTaskResult | null>> {
  const ids = [...new Set(taskIds.filter((x): x is string => !!x))];
  if (!ids.length) return new Map();
  const tasks: { id: string; prSummary: string | null; prUrl: string | null; prUrls: string | null }[] = await db.task
    .findMany({ where: { id: { in: ids } }, select: { id: true, prSummary: true, prUrl: true, prUrls: true } })
    .catch(() => []);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const entries = await Promise.all(ids.map(async (id): Promise<[string, InboxTaskResult | null]> => {
    try {
      const start: { createdAt: Date } | null = await db.taskLog.findFirst({ where: { taskId: id, ...RUN_START_WHERE }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
      const last: { content: string } | null = await db.taskLog.findFirst({
        where: { taskId: id, level: "info", ...(start ? { createdAt: { gte: start.createdAt } } : {}) },
        orderBy: { createdAt: "desc" },
        select: { content: true },
      });
      const t = byId.get(id);
      const changes = t ? displayChangesSummary(t.prSummary, !!t.prUrl || Object.keys(parsePRUrls(t.prUrls) ?? {}).length > 0) : null;
      return [id, taskResult({ agentResult: last?.content ?? null, changesSummary: changes }, limit)];
    } catch {
      return [id, null];
    }
  }));
  return new Map(entries);
}

async function attachResults(db: Db, items: InboxItem[], limit: number): Promise<InboxItem[]> {
  const results = await loadTaskResults(db, items.map((it) => it.task?.id), limit);
  return withTaskResults(items, results);
}

// ---------------------------------------------------------------------------------------
// Read / unread (InboxRead, per user)
// ---------------------------------------------------------------------------------------

/** The viewer's read marks (item id → version read) for these items. */
async function loadReadMarks(db: Db, viewer: InboxViewer, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows: { itemId: string; version: string }[] = await db.inboxRead
    .findMany({ where: { userKey: userPreferenceKey(viewer.userId), itemId: { in: ids } }, select: { itemId: true, version: true } })
    .catch(() => []);
  return new Map(rows.map((r) => [r.itemId, r.version]));
}

/** Marks older than this whose item isn't open any more are pruned when the viewer marks items. */
const READ_MARK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Marks items read (at their current version) or unread for the viewer — the page (opening an
 * item, "Mark all as read", "Mark unread" / u), POST /api/inbox/read and /api/v1/inbox/read.
 * Ids that aren't open items are ignored. Items on an agent's Approvals tab keep read marks too,
 * but the unread count returned (the badge) is the Inbox's. Returns how many were changed and
 * that count.
 */
export async function markInboxRead(
  input: { ids?: unknown; read?: unknown },
  viewer: InboxViewer,
  db: Db = prisma,
): Promise<InboxResult<{ updated: number; ids: string[]; read: boolean; unread: number }>> {
  if (!Array.isArray(input.ids) || input.ids.length > 1000 || !input.ids.every((x) => typeof x === "string")) {
    return fail(400, "invalid_request", "'ids' must be a list of Inbox item ids (at most 1000).");
  }
  if (input.read !== undefined && typeof input.read !== "boolean") return fail(400, "invalid_request", "'read' must be true or false.");
  const read = input.read !== false;
  const items = await loadInboxItems(db, viewer, { agentItems: true });
  const byId = new Map(items.map((it) => [it.id, it]));
  const ids = [...new Set(input.ids as string[])].filter((id) => byId.has(id));
  const userKey = userPreferenceKey(viewer.userId);
  if (read) {
    for (const id of ids) {
      const version = inboxItemVersion(byId.get(id)!);
      await db.inboxRead.upsert({
        where: { userKey_itemId: { userKey, itemId: id } },
        create: { userKey, itemId: id, version },
        update: { version, readAt: new Date() },
      });
    }
  } else if (ids.length) {
    await db.inboxRead.deleteMany({ where: { userKey, itemId: { in: ids } } });
  }
  // Housekeeping: marks of items decided long ago.
  await db.inboxRead
    .deleteMany({ where: { userKey, itemId: { notIn: items.map((it) => it.id) }, readAt: { lt: new Date(Date.now() - READ_MARK_RETENTION_MS) } } })
    .catch(() => {});
  const after = items.map((it) => (ids.includes(it.id) ? { ...it, read } : it));
  return { ok: true, value: { updated: ids.length, ids, read, unread: unreadCount(after.filter(isInInbox)) } };
}

export interface InboxListing {
  items: InboxItem[];
  /** Every open item that needs the user (unfiltered): counts.all without the agents' updates. */
  needsYou: number;
  /** Unread open items (unfiltered) — the sidebar's Inbox badge. */
  unread: number;
  /** Counts over every open item (not just the filtered ones) — the chips. */
  counts: InboxCounts;
  sources: InboxSource[];
  /** The Workload filter's options: the enabled workloads with their counts (over every item). */
  workloads: { id: string; label: string; count: number }[];
  /** The Repository filter's options: repo aliases in the items (within the workload filter) with counts. */
  repos: { alias: string; count: number }[];
  /** Items matching the filters, before `limit` was applied. */
  total: number;
  /** Whether any filter narrowed the list. */
  filtered: boolean;
}

/**
 * list_inbox / GET /api/inbox / GET /api/v1/inbox: optional type, agent (id or "tasks"), task
 * (id), workload (a workload id), repo (an alias), unread (true = unread only), status ("open")
 * and limit. `viewer` adds their chat actions and read flags.
 */
export async function listInbox(
  input: { type?: unknown; agent?: unknown; task?: unknown; status?: unknown; limit?: unknown; workload?: unknown; repo?: unknown; unread?: unknown } = {},
  db: Db = prisma,
  viewer: InboxViewer | null = null,
): Promise<InboxResult<InboxListing>> {
  // Only open items are listed — a decided item leaves the Inbox (its record stays on the task / agent).
  if (input.status !== undefined && input.status !== null && input.status !== "" && input.status !== "open") {
    return fail(400, "invalid_request", "'status' must be \"open\". Decided items leave the Inbox.");
  }
  const task = typeof input.task === "string" && input.task.trim() ? input.task.trim() : null;
  const type = input.type === undefined || input.type === null || input.type === "" || input.type === "all" ? null : input.type;
  if (type !== null && !isInboxType(type)) return fail(400, "invalid_request", `'type' must be one of: ${INBOX_TYPES.join(", ")}.`);
  const agent = typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : null;
  let limit = 200;
  if (input.limit !== undefined && input.limit !== null && input.limit !== "") {
    const n = Number(input.limit);
    if (!Number.isInteger(n) || n < 1 || n > 500) return fail(400, "invalid_request", "'limit' must be a whole number from 1 to 500.");
    limit = n;
  }
  const workload = typeof input.workload === "string" && input.workload.trim() && input.workload.trim() !== "all" ? input.workload.trim() : null;
  if (workload !== null && !WORKLOAD_PLUGINS.some((w) => w.id === workload)) {
    return fail(400, "invalid_request", `'workload' must be one of: ${WORKLOAD_PLUGINS.map((w) => w.id).join(", ")}.`);
  }
  const repo = typeof input.repo === "string" && input.repo.trim() && input.repo.trim() !== "all" ? input.repo.trim() : null;
  const unreadOnly = input.unread === true || input.unread === "true" || input.unread === "1" || input.unread === 1;
  if (input.unread !== undefined && input.unread !== null && input.unread !== "" && !unreadOnly && ![false, "false", "0", 0].includes(input.unread as never)) {
    return fail(400, "invalid_request", "'unread' must be true or false.");
  }
  const [all, enabled] = await Promise.all([loadInboxItems(db, viewer, { reviews: type === "review" }), getEnabledPlugins(db).catch(() => ({}))]);
  const filter = { type, source: agent, workload, repo, unread: unreadOnly };
  const shown = filterInbox(all, filter).filter((it) => !task || it.task?.id === task);
  const counts = inboxCounts(all);
  return {
    ok: true,
    value: {
      // Each task's result as a preview; the full text is one item away (getInboxItem).
      items: await attachResults(db, shown.slice(0, limit), RESULT_PREVIEW_LIMIT),
      needsYou: needsYouTotal(counts),
      unread: unreadCount(all),
      counts,
      sources: inboxSources(all),
      workloads: inboxWorkloads(all, enabledWorkloads(enabled as Record<string, boolean>)),
      // Repos within the workload filter (the Repository filter sits under it).
      repos: inboxRepos(filterInbox(all, { workload })),
      total: shown.length,
      filtered: hasActiveFilter(filter) || !!task,
    },
  };
}

/**
 * GET /api/agents/{id}/approvals: what's on an agent's Approvals tab — its proposals and planned
 * tasks (only there), and its approvals, which the Inbox lists too — with the viewer's read flags.
 */
export async function listAgentApprovals(agentId: string, db: Db = prisma, viewer: InboxViewer | null = null): Promise<InboxItem[]> {
  const items = agentApprovals(await loadInboxItems(db, viewer, { agentItems: true }), agentId);
  return attachResults(db, items, RESULT_PREVIEW_LIMIT);
}

/** GET /api/agents/{id}/inbox: the agent page's Inbox tab (agentInboxItems), with the viewer's read flags. */
export async function listAgentInbox(agentId: string, db: Db = prisma, viewer: InboxViewer | null = null): Promise<InboxItem[]> {
  return attachResults(db, agentInboxItems(await loadInboxItems(db, viewer), agentId), RESULT_PREVIEW_LIMIT);
}

/** Which decisions need feedback, from an item's actions (null for one it doesn't offer). */
export function feedbackRequirements(item: InboxItem): Record<InboxDecision, "none" | "optional" | "required" | null> {
  return {
    approve: item.actions.primary?.feedback ?? null,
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

/**
 * get_inbox_item / GET /api/v1/inbox/{id}: one open item in full (body, preview, agent/task,
 * actions, read flag), including an agent's proposal or memory note, which list_inbox leaves out.
 * Read-only: it doesn't mark the item read.
 */
export async function getInboxItem(id: unknown, db: Db = prisma, viewer: InboxViewer | null = null): Promise<InboxResult<InboxItemDetail>> {
  const parsed = parseInboxId(id);
  if (!parsed) return fail(400, "invalid_request", "'id' must be an inbox item id such as \"review:<taskId>\" (from list_inbox).");
  const key = `${parsed.kind}:${parsed.ref}`;
  const item = (await loadInboxItems(db, viewer, { reviews: parsed.kind === "review", agentItems: true })).find((it) => it.id === key);
  if (!item) {
    if (parsed.kind === "chat_action") {
      const a = await db.assistantAction.findUnique({ where: { id: parsed.ref }, select: { status: true } }).catch(() => null);
      return fail(404, "not_found", a
        ? `Chat action '${key}' isn't waiting for a decision any more (it's ${a.status === "pending" ? "expired or from before the chat was cleared" : a.status}).`
        : `No chat action '${key}': its conversation was deleted or its history cleared.`);
    }
    return fail(404, "not_found", `No open Inbox item '${key}'. It may have been decided already${parsed.kind === "agent_update" ? ", dismissed or replaced by a newer update" : ""}.`);
  }
  const feedback = feedbackRequirements(item);
  const [full] = await attachResults(db, [item], RESULT_FULL_LIMIT);
  return {
    ok: true,
    value: {
      item: full,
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
  if (kind === "run_flag") {
    const f = await db.runFlag.findUnique({ where: { id: ref }, select: { taskId: true } });
    const t = f ? await db.task.findUnique({ where: { id: f.taskId }, select: { agentId: true } }) : null;
    return { taskId: f?.taskId ?? null, agentId: t?.agentId ?? null };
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
  if (kind === "agent_suggestion") {
    const s = await db.agentSuggestion.findUnique({ where: { id: ref }, select: { agentId: true } });
    return { taskId: null, agentId: s?.agentId ?? null };
  }
  if (kind === "agent_update") {
    const c = await db.agentCycle.findUnique({ where: { id: ref }, select: { taskId: true, agentId: true } });
    return { taskId: c?.taskId ?? null, agentId: c?.agentId ?? null };
  }
  if (kind === "voice_rule") {
    const v = await db.voiceSuggestion.findUnique({ where: { id: ref }, select: { taskId: true } });
    return { taskId: v?.taskId ?? null, agentId: null };
  }
  return { taskId: null, agentId: null };
}

/** How many items in the viewer's Inbox need them (not updates). */
export async function countInbox(db: Db = prisma, viewer: InboxViewer | null = null): Promise<number> {
  return (await loadInboxItems(db, viewer)).filter(needsDecision).length;
}

/**
 * Carry out a decision on one item: `approve` (the item's primary action — Approve, Retry,
 * Mark done, Accept), `reject` (Request changes, Decline, Dismiss) or `reply` (a message to the
 * task's agent). `feedback` is the notes / reason / reply text; some actions require it. Works for
 * every kind, the ones shown on an agent's page (proposal, memory_note) included.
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
