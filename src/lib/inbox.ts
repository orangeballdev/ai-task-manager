// The Inbox: everything that needs the user, in one list — team stage approvals and tool
// requests (tasks awaiting_approval), approval requests raised by approval rules ("push to
// main", "post publicly", "send a customer reply" — src/lib/approval-rules.ts), finished tasks
// In Review, the caller's assistant-chat actions waiting for Approve / Reject (chat_action), runs that flagged
// their result for the user (run_flag — src/lib/run-flags.ts), and (an extension point, no
// producer yet) agent questions.
//
// Two kinds are waiting items without being in the Inbox: an agent's proposals and planned tasks
// are on its page's Approvals tab, and the notes it wants to remember on its Memory tab
// (src/lib/agent-memory.ts). placeOf() is the one rule for that. They share the item shape, the
// decisions and the ids with everything else, but no Inbox list, count or badge includes them.
//
// One kind is in the Inbox without waiting for anything: agent_update, the one or two sentences an
// agent's latest cycle had to report (src/lib/agent-updates.ts). It can be read and dismissed, it
// counts as unread, and it's left out of everything that says "needs you" (needsDecision()).
//
// Every item carries its workload and repo aliases (the Workload / Repository filters), and a
// read flag per user (like email: opening marks it read, deciding removes it).
//
// Pure: item shapes, the builders that turn DB rows into items, filtering / counts / day
// groups, which decision each button makes, the list ⇄ split view preference and the keyboard
// selection. No I/O — unit-tested in src/lib/__tests__/inbox.test.ts. The DB half (loading the
// items, carrying out a decision through the existing task / proposal actions) is
// src/lib/inbox-store.ts, shared by /api/inbox (the page), /api/v1/inbox and the MCP tools
// list_inbox / get_inbox_item / decide_inbox_item.
//
// Adding a new kind of item (e.g. agent questions once agents can ask one): add the kind to
// INBOX_KINDS with its type, write a builder here that returns an InboxItem, and register an
// InboxProvider (load + decide) in src/lib/inbox-store.ts. Nothing else changes: the page,
// the badge, the agent status and the API/MCP read the same list. A kind that belongs on an
// agent's page instead of in the Inbox also gets a line in AGENT_PAGE_KINDS.
import { CALL_CONNECTED_TOOL, externalCallView, LIST_CONNECTED_TOOLS, type ExternalCallView } from "./external-call-view";
import { parseTaskPlan } from "./task-suggestions";
import type { BranchPreview } from "./task-branches";
import { awaitingApprovalIndex, parseTeamProgress } from "./team-progress";
import { parseToolRequestState, type ToolRequestItem } from "./agent-packages";
import { recentRowContext } from "./shell";
import type { AlwaysAllowTarget } from "./approval-rules";
import { deriveAlias, type ActionSummary } from "./assistant";

// ---------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------

/** The filter chips: what kind of attention an item needs. */
export const INBOX_TYPES = ["approval", "flagged", "proposal", "review", "question", "update"] as const;
export type InboxType = (typeof INBOX_TYPES)[number];

export const INBOX_TYPE_LABELS: Record<InboxType, string> = {
  approval: "Approvals",
  flagged: "Flagged",
  proposal: "Proposals",
  review: "To review",
  question: "Questions",
  update: "Updates",
};

/** Where an item comes from. Each kind maps to one type and one way of deciding it. */
export const INBOX_KINDS = ["team_stage", "tool_request", "rule_approval", "memory_note", "agent_suggestion", "voice_rule", "chat_action", "run_flag", "review", "proposal", "question", "agent_update"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

export const KIND_TYPE: Record<InboxKind, InboxType> = {
  team_stage: "approval",
  tool_request: "approval",
  rule_approval: "approval",
  memory_note: "approval",
  agent_suggestion: "approval",
  voice_rule: "approval",
  chat_action: "approval",
  run_flag: "flagged",
  review: "review",
  proposal: "proposal",
  question: "question",
  agent_update: "update",
};

/** What a button does: the primary action, the secondary (negative) one, or a free reply. */
export const INBOX_DECISIONS = ["approve", "reject", "reply"] as const;
export type InboxDecision = (typeof INBOX_DECISIONS)[number];

/** "info" = nothing to decide (an agent's update). */
export type InboxTone = "needs" | "review" | "bad" | "info";

export interface InboxAgentRef {
  id: string;
  name: string;
  href: string;
  initials: string;
  avatarBg: string;
  avatarFg: string;
}

export interface InboxTaskRef {
  id: string;
  title: string;
  href: string;
  workload: string;
  /** Repo alias(es) or the workload id. */
  context: string;
  contextIsRepo: boolean;
  status: string;
  /** Every repo alias of the task. */
  repos: string[];
}

/** The assistant conversation a chat_action item came from. */
export interface InboxConversationRef {
  id: string;
  title: string;
  href: string;
  /** "app" (the Chat page), "slack" or "webhook". */
  source: string;
}

/** A compact visual under the summary (the list) and above the body (the detail pane). */
export type InboxPreview =
  | { kind: "steps"; steps: { name: string; state: "done" | "current" | "todo" }[] }
  | { kind: "packages"; items: { label: string; reason: string }[]; note?: string }
  | { kind: "text"; label: string; text: string }
  | { kind: "media"; items: { src: string; caption: string }[] }
  | { kind: "links"; items: { label: string; href: string }[] }
  /** A before/after line diff (an agent's proposed instructions edit); `+` added, `-` removed. */
  | { kind: "diff"; label: string; lines: { op: " " | "+" | "-"; text: string }[] };

/** What an item's task ended with — shown under the item, markdown. */
export interface InboxTaskResult {
  /** "agent": the latest run's last agent message; "changes": the changes / PR summary. */
  source: "agent" | "changes";
  /** Markdown; clipped to the preview length in the list. */
  text: string;
  /** Whether `text` was clipped (the full text comes from GET /api/inbox/item). */
  truncated: boolean;
  /** Characters of the full result. */
  length: number;
}

export interface InboxActionSpec {
  decision: InboxDecision;
  label: string;
  /** Whether the feedback box is used: required (e.g. request changes), optional notes, or ignored. */
  feedback: "none" | "optional" | "required";
  /** Past tense for the collapsed item ("Approved", "Changes requested"). */
  done: string;
  /** "Always allow this tool": approve, and allow the tool from now on. */
  alwaysAllow?: boolean;
}

export interface InboxItem {
  /** Stable id: `<kind>:<source id>` (a task id or a proposal id). */
  id: string;
  kind: InboxKind;
  type: InboxType;
  /** Small tag next to the source: "Team stage approval", "Tool request", "Finished · Review". */
  tag: string;
  title: string;
  /** One or two sentences shown in the list. */
  summary: string;
  /** The complete content (a stage's output, a result summary, a proposal's full description,
   * a draft reply) — the split view's detail pane shows it in full; the list clips it. */
  body: string | null;
  preview: InboxPreview | null;
  createdAt: string;
  tone: InboxTone;
  /** The agent it comes from (null = a plain task, or a rule with no agent). */
  agent: InboxAgentRef | null;
  /** The task it is about (null for a proposal that hasn't become a task yet). */
  task: InboxTaskRef | null;
  /** The workload it belongs to (its task's, or the repo/workload of what a chat action touches); null = unknown. */
  workload: string | null;
  /** Repo aliases it concerns (the Repository filter); empty when none. */
  repos: string[];
  /** proposal only: the branch its task starts from and where the work goes; null without a repository. */
  branches?: BranchPreview | null;
  /** chat_action only: the conversation it came from (Open goes there). */
  conversation?: InboxConversationRef | null;
  /** rule_approval on an external tool: what the Inbox page's "Always allow this tool" would allow. */
  alwaysAllow?: AlwaysAllowTarget | null;
  /** rule_approval on an external tool: the exact call, laid out, and what each decision does. */
  call?: (ExternalCallView & { approve: string; reject: string; why: string }) | null;
  /** run_flag: how pressing it is. Urgent items sort to the top of the Inbox. */
  level?: "attention" | "urgent" | null;
  /** It deletes / cancels something that can't be undone (shown with a warning). */
  destructive?: boolean;
  /** Whether the caller has opened it since it last changed (set by the store per user; absent = unread). */
  read?: boolean;
  /**
   * Its task's result (the latest run's last agent message, else the changes / PR summary).
   * Set by listInbox (a preview, `truncated` when clipped) and getInboxItem (in full); null =
   * the task has no result yet; absent = not loaded (no task, or the badge / agent status).
   */
  result?: InboxTaskResult | null;
  /** Where "Open" goes: the task page or the agent page (the Inbox itself for a proposal with no agent). */
  href: string;
  /** `primary` is null when there's nothing to approve (agent_update, which is only dismissed). */
  actions: { primary: InboxActionSpec | null; secondary: InboxActionSpec; reply: InboxActionSpec | null };
  /** Placeholder for the reply / feedback box ("Reply to Docs bot…"). */
  replyPlaceholder: string;
}

// ---------------------------------------------------------------------------------------
// Builders (DB rows → items)
// ---------------------------------------------------------------------------------------

/** The fields of a Task row the builders read (a lean select in inbox-store.ts). */
export interface InboxTaskRow {
  id: string;
  title: string;
  description?: string | null;
  workload: string | null;
  status: string;
  reviewStatus: string | null;
  prSummary: string | null;
  prUrl: string | null;
  teamProgress: string | null;
  toolRequest: string | null;
  agentId: string | null;
  updatedAt: Date;
  repos: { alias: string }[];
}

export interface InboxProposalRow {
  id: string;
  title: string;
  description: string;
  rationale: string;
  size: string;
  category: string;
  repoAlias: string;
  repoUrl: string;
  agentId: string | null;
  /** Set on a task the agent planned that needs approval (task-suggestions.ts TaskPlan). */
  taskPlan?: string | null;
  createdAt: Date;
}

/** The latest rewrite the user asked for ("Request changes"), once it ended. */
export interface InboxProposalRevision {
  feedback: string;
  note: string | null;
  /** Why the rewrite failed (the proposal is unchanged), or null. */
  error: string | null;
  finishedAt: Date;
  /** Before → after; empty when nothing changed. */
  diff: { op: " " | "+" | "-"; text: string }[];
}

const BODY_LIMIT = 20_000;
const SUMMARY_LIMIT = 280;

function clip(s: string | null | undefined, n: number): string {
  const t = (s ?? "").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

/** The first non-heading paragraph of some markdown, flattened to one line. */
export function firstParagraph(md: string | null | undefined): string {
  const blocks = (md ?? "").split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const para = blocks.find((b) => !/^#{1,6}\s/.test(b) && !/^```/.test(b)) ?? blocks[0] ?? "";
  return para.replace(/^[-*]\s+/gm, "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
}

function taskRef(row: InboxTaskRow): InboxTaskRef {
  return {
    id: row.id,
    title: row.title,
    href: `/tasks/${row.id}`,
    workload: row.workload || "coding",
    context: recentRowContext(row),
    contextIsRepo: row.repos.length > 0,
    status: row.status,
    repos: row.repos.map((r) => r.alias),
  };
}

/** An item's workload / repos from its task row. */
function taskFacets(row: InboxTaskRow | null): { workload: string | null; repos: string[] } {
  if (!row) return { workload: null, repos: [] };
  return { workload: row.workload || "coding", repos: [...new Set(row.repos.map((r) => r.alias))] };
}

const replyTo = (agent: InboxAgentRef | null, fallback: string) => `Reply to ${agent?.name ?? fallback}…`;

/** A task waiting on a team stage approval → one item. Null when no stage is waiting. */
export function teamStageItem(row: InboxTaskRow, agent: InboxAgentRef | null): InboxItem | null {
  const progress = parseTeamProgress(row.teamProgress);
  const index = awaitingApprovalIndex(progress);
  if (!progress || index < 0) return null;
  const stage = progress.stages[index];
  const next = progress.stages[index + 1];
  const files = (stage.files ?? []).map((f) => f.path).filter(Boolean);
  return {
    id: `team_stage:${row.id}`,
    kind: "team_stage",
    type: "approval",
    tag: "Team stage approval",
    title: `${stage.name} stage finished: approve to start ${next ? next.name : "the next stage"}`,
    summary: clip(firstParagraph(stage.output) || `“${row.title}” on ${progress.teamName} is waiting for your go-ahead.`, SUMMARY_LIMIT),
    body: stage.output ? clip(stage.output, BODY_LIMIT) : null,
    preview: {
      kind: "steps",
      // The waiting stage and everything before it are done; the next one starts on approval.
      steps: progress.stages.map((s, i) => ({ name: s.name, state: i <= index ? "done" : i === index + 1 ? "current" : "todo" })),
    },
    createdAt: (stage.finishedAt ? new Date(stage.finishedAt) : row.updatedAt).toISOString(),
    tone: "needs",
    agent,
    task: taskRef(row),
    ...taskFacets(row),
    href: `/tasks/${row.id}#team`,
    actions: {
      primary: { decision: "approve", label: "Approve", feedback: "optional", done: "Approved" },
      secondary: { decision: "reject", label: "Request changes", feedback: "required", done: "Changes requested" },
      reply: { decision: "reply", label: "Reply", feedback: "required", done: "Reply sent" },
    },
    replyPlaceholder: files.length ? `Notes for ${next?.name ?? "the next stage"} (it changed ${files.length} file${files.length === 1 ? "" : "s"})…` : replyTo(agent, stage.name),
  };
}

function toolItemLabel(item: ToolRequestItem): string {
  return item.kind === "component" ? item.label : `${item.kind} · ${item.spec}`;
}

/** A task waiting on a tool request (pending, or a failed download to retry) → one item. */
export function toolRequestItem(row: InboxTaskRow, agent: InboxAgentRef | null): InboxItem | null {
  const state = parseToolRequestState(row.toolRequest);
  if (!state || (state.status !== "pending" && state.status !== "failed")) return null;
  const failed = state.status === "failed";
  const names = state.items.map((i) => (i.kind === "component" ? i.label : i.spec));
  const reasons = [...new Set(state.items.map((i) => i.reason.trim()).filter(Boolean))];
  return {
    id: `tool_request:${row.id}`,
    kind: "tool_request",
    type: "approval",
    tag: failed ? "Tool request · download failed" : "Tool request",
    title: `Install ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} for “${clip(row.title, 80)}”`,
    summary: clip(failed ? `The download failed${state.error ? `: ${state.error}` : ""}. Retry, or let the task carry on without it.` : reasons[0] ? `“${reasons[0]}” The task is paused until you decide.` : "The task is paused until you decide.", SUMMARY_LIMIT),
    body: reasons.length > 1 ? reasons.map((r) => `- ${r}`).join("\n") : null,
    preview: { kind: "packages", items: state.items.map((i) => ({ label: toolItemLabel(i), reason: i.reason })), note: "Installed for every later task" },
    createdAt: new Date(state.requestedAt || row.updatedAt).toISOString(),
    tone: failed ? "bad" : "needs",
    agent,
    task: taskRef(row),
    ...taskFacets(row),
    href: `/tasks/${row.id}#tool-request`,
    actions: {
      primary: { decision: "approve", label: failed ? "Retry" : "Approve", feedback: "optional", done: "Approved" },
      secondary: { decision: "reject", label: "Decline", feedback: "optional", done: "Declined" },
      reply: { decision: "reply", label: "Reply", feedback: "required", done: "Reply sent" },
    },
    replyPlaceholder: replyTo(agent, "the agent"),
  };
}

/** A finished task In Review with no decision yet → one item. */
export function reviewItem(row: InboxTaskRow, agent: InboxAgentRef | null): InboxItem {
  const summary = firstParagraph(row.prSummary);
  const links: { label: string; href: string }[] = row.prUrl ? [{ label: "Pull request", href: row.prUrl }] : [];
  return {
    id: `review:${row.id}`,
    kind: "review",
    type: "review",
    tag: row.status === "no_changes" ? "Finished · no changes" : "Finished · Review",
    title: row.title,
    summary: clip(summary || "Finished. Review the result and mark it done, or ask for changes.", SUMMARY_LIMIT),
    body: row.prSummary ? clip(row.prSummary, BODY_LIMIT) : null,
    preview: links.length ? { kind: "links", items: links } : null,
    createdAt: row.updatedAt.toISOString(),
    tone: "review",
    agent,
    task: taskRef(row),
    ...taskFacets(row),
    href: `/tasks/${row.id}`,
    actions: {
      primary: { decision: "approve", label: "Mark done", feedback: "optional", done: "Marked done" },
      secondary: { decision: "reject", label: "Request changes", feedback: "required", done: "Changes requested" },
      reply: { decision: "reply", label: "Reply", feedback: "required", done: "Follow-up sent" },
    },
    replyPlaceholder: agent ? replyTo(agent, "") : "Ask for a follow-up…",
  };
}

/** An open RunFlag (src/lib/run-flags.ts): a run flagged its result for the user. */
export interface InboxRunFlagRow {
  id: string;
  taskId: string;
  scheduleId: string | null;
  level: string;
  reason: string;
  count: number;
  firstRaisedAt: Date | string;
  lastRaisedAt: Date | string;
}

const iso = (d: Date | string) => new Date(d).toISOString();

/**
 * A flagged run → one item: the run's reason as the title, its result under it (withTaskResults),
 * and a link to the task. "Mark as dealt with" / "Dismiss" close it (nothing else happens); Reply
 * sends the task a follow-up. Its version is when it was last raised, so a repeat from the same
 * schedule makes it unread again.
 */
export function runFlagItem(f: InboxRunFlagRow, task: InboxTaskRow | null, agent: InboxAgentRef | null): InboxItem {
  const urgent = f.level === "urgent";
  const repeat = f.count > 1 ? ` Raised by ${f.count} runs since ${iso(f.firstRaisedAt).slice(0, 10)}.` : "";
  const from = task ? `“${clip(task.title, 120)}”${f.scheduleId ? " (scheduled)" : ""}` : "A run";
  return {
    id: `run_flag:${f.id}`,
    kind: "run_flag",
    type: "flagged",
    tag: `${urgent ? "Urgent" : "Needs attention"}${f.count > 1 ? ` · ${f.count}×` : ""}`,
    title: clip(f.reason, 300),
    summary: clip(`${from} flagged this for you.${repeat}`, SUMMARY_LIMIT),
    body: [
      f.reason,
      `${from} flagged its result as ${urgent ? "urgent" : "needing your attention"}.${repeat}`,
      "Mark it as dealt with once you've handled it. That only closes this item: it doesn't approve, re-run or start anything. Replying runs the task again, which closes it too.",
    ].join("\n\n"),
    preview: null,
    createdAt: iso(f.lastRaisedAt),
    tone: urgent ? "bad" : "needs",
    level: urgent ? "urgent" : "attention",
    agent,
    task: task ? taskRef(task) : null,
    ...taskFacets(task),
    href: task ? `/tasks/${task.id}` : "/inbox",
    actions: {
      primary: { decision: "approve", label: "Mark as dealt with", feedback: "optional", done: "Dealt with" },
      secondary: { decision: "reject", label: "Dismiss", feedback: "optional", done: "Dismissed" },
      reply: task ? { decision: "reply", label: "Reply", feedback: "required", done: "Follow-up sent" } : null,
    },
    replyPlaceholder: task ? "A note, or a follow-up for the task (Reply runs it again)…" : "A note (optional)…",
  };
}

/** An agent's latest cycle with an update (AgentCycle.update — src/lib/agent-updates.ts). */
export interface InboxAgentUpdateRow {
  /** The cycle's id. */
  id: string;
  update: string;
  updateKind: string | null;
  finishedAt: Date | string;
  /** Whether the cycle proposed tasks / memory notes: they wait on the agent's page, so link there. */
  hasProposals: boolean;
  hasNotes: boolean;
}

/** Where a cycle is shown: its entry in the history on the agent's page. */
export const cycleHref = (agentId: string, cycleId: string): string => `/agents/${agentId}#cycle-${cycleId}`;

/**
 * What an agent's cycle had to report → one item to read. Nothing to approve: Dismiss is the only
 * action, and the link goes to the full cycle. A failed cycle or a blocked agent reads the same way.
 */
export function agentUpdateItem(u: InboxAgentUpdateRow, agent: InboxAgentRef): InboxItem {
  const links = [
    ...(u.hasProposals ? [{ label: "Its approvals", href: `${agent.href}#approvals` }] : []),
    ...(u.hasNotes ? [{ label: "Its memory notes", href: `${agent.href}#memory` }] : []),
  ];
  const problem = u.updateKind === "failed" || u.updateKind === "blocked";
  return {
    id: `agent_update:${u.id}`,
    kind: "agent_update",
    type: "update",
    tag: u.updateKind === "blocked" ? "Blocked" : u.updateKind === "failed" ? "Problem" : "Update",
    title: u.updateKind === "blocked" ? `${agent.name} is blocked` : u.updateKind === "failed" ? `${agent.name} ran into a problem` : `Update from ${agent.name}`,
    summary: clip(u.update, SUMMARY_LIMIT),
    body: null,
    preview: links.length ? { kind: "links", items: links } : null,
    createdAt: iso(u.finishedAt),
    tone: problem ? "bad" : "info",
    agent,
    task: null,
    workload: null,
    repos: [],
    href: cycleHref(agent.id, u.id),
    actions: {
      primary: null,
      secondary: { decision: "reject", label: "Dismiss", feedback: "none", done: "Dismissed" },
      reply: null,
    },
    replyPlaceholder: "",
  };
}

// ---------------------------------------------------------------------------------------
// Task results (the agent's final message / the changes summary)
// ---------------------------------------------------------------------------------------

/** The result preview listInbox sends per item (the page polls the list every 10 s). */
export const RESULT_PREVIEW_LIMIT = 1_500;
/** The most getInboxItem / GET /api/inbox/item sends. */
export const RESULT_FULL_LIMIT = BODY_LIMIT;

/** Clips markdown to `n` characters, at a line or word break when there's one near the end. */
export function clipMarkdown(md: string, n: number): string {
  const t = md.trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  const br = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(" "));
  let out = (br > n * 0.6 ? cut.slice(0, br) : cut).trimEnd();
  // An unclosed code fence would swallow the rest of the item.
  if ((out.match(/^```/gm) ?? []).length % 2 === 1) out += "\n```";
  return `${out}…`;
}

/**
 * A task's result for the Inbox: its latest run's last agent message, else its changes / PR
 * summary. Null when it has neither. `limit` clips the text (the list sends a preview).
 */
export function taskResult(src: { agentResult?: string | null; changesSummary?: string | null }, limit: number = RESULT_FULL_LIMIT): InboxTaskResult | null {
  const agent = src.agentResult?.trim();
  const changes = src.changesSummary?.trim();
  const full = agent || changes;
  if (!full) return null;
  const text = clipMarkdown(full, limit);
  return { source: agent ? "agent" : "changes", text, truncated: text !== full, length: full.length };
}

/** Whether a (possibly clipped) result is the start of an item's body. */
function sameText(body: string, result: string): boolean {
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  const head = norm(result.replace(/(\n```)?…$/, ""));
  return head.length > 0 && norm(body).startsWith(head);
}

/** Results longer than this (or than RESULT_COLLAPSE_LINES lines) start collapsed. */
export const RESULT_COLLAPSE_CHARS = 600;
export const RESULT_COLLAPSE_LINES = 10;

/** Whether a result starts collapsed with "Show more" (long, or only a preview of it was sent). */
export function resultIsLong(r: Pick<InboxTaskResult, "text" | "truncated">): boolean {
  return r.truncated || r.text.length > RESULT_COLLAPSE_CHARS || r.text.split("\n").length > RESULT_COLLAPSE_LINES;
}

/** The heading over a result: what the agent said, or the changes summary. */
export function resultLabel(r: Pick<InboxTaskResult, "source">): string {
  return r.source === "agent" ? "Task result" : "Changes summary";
}

/**
 * Sets each task-linked item's `result` from the results by task id (missing = none yet). An
 * item whose body already is that text (a review's changes summary, a team stage's output) gets
 * null, so the same text isn't shown twice. Items with no task are left as they are.
 */
export function withTaskResults(items: InboxItem[], results: ReadonlyMap<string, InboxTaskResult | null>): InboxItem[] {
  return items.map((it) => {
    if (!it.task) return it;
    const r = results.get(it.task.id) ?? null;
    const dup = !!r && !!it.body && sameText(it.body, r.text);
    return { ...it, result: dup ? null : r };
  });
}

/** A pending proposal → one item. `agent` is null for ones left by the removed per-repo scans. */
export function proposalItem(p: InboxProposalRow, agent: InboxAgentRef | null, revision: InboxProposalRevision | null = null, branches: BranchPreview | null = null): InboxItem {
  const plan = parseTaskPlan(p.taskPlan);
  const what = !revision ? (plan ? "New task" : "Proposal") : revision.error ? "Couldn't revise" : "Revised";
  const asked = revision ? `You asked: “${clip(revision.feedback.replace(/\s+/g, " "), 120)}”. ` : "";
  const outcome = !revision ? "" : revision.error ? `The proposal is unchanged: ${revision.error}` : revision.note ?? (revision.diff.length ? "Rewritten as shown." : "Nothing was changed.");
  const repos = plan ? plan.repos.map((r) => r.alias) : p.repoAlias ? [p.repoAlias] : [];
  return {
    id: `proposal:${p.id}`,
    kind: "proposal",
    type: "proposal",
    tag: `${what} · ${repos.join(", ") || "no repo"}`,
    title: p.title,
    summary: revision ? clip(`${asked}${outcome}`, 800) : clip(p.rationale || firstParagraph(p.description), SUMMARY_LIMIT),
    body: clip(p.description, BODY_LIMIT) || null,
    preview: revision?.diff.length ? { kind: "diff", label: "Proposal", lines: revision.diff } : null,
    // Back from a rewrite it's a new version: at the top and unread again.
    createdAt: (revision?.finishedAt ?? p.createdAt).toISOString(),
    tone: revision?.error ? "bad" : "review",
    agent,
    task: null,
    workload: repos.length ? "coding" : null,
    repos,
    branches,
    href: agent ? `${agent.href}#approvals` : "/inbox",
    actions: {
      primary: { decision: "approve", label: "Approve & start", feedback: "none", done: "Approved" },
      secondary: { decision: "reject", label: "Dismiss", feedback: "optional", done: "Dismissed" },
      reply: { decision: "reply", label: "Request changes", feedback: "required", done: "Changes requested" },
    },
    replyPlaceholder: "What should change?",
  };
}

/** A learned note an agent proposed for its memory (AgentMemoryNote, status pending). */
export interface InboxMemoryNoteRow {
  id: string;
  agentId: string;
  text: string;
  reason: string | null;
  createdAt: Date;
  /** Tokens the agent's approved learned notes use now, and its cap. */
  usedTokens: number;
  capTokens: number;
}

/** A proposed memory note → one item: Approve keeps it (within the cap), Discard drops it. */
export function memoryNoteItem(n: InboxMemoryNoteRow, agent: InboxAgentRef | null, noteTokens: number): InboxItem {
  const after = n.usedTokens + noteTokens;
  const fits = after <= n.capTokens;
  const size = `≈${noteTokens} tokens · memory would be ${after.toLocaleString("en-US")} / ${n.capTokens.toLocaleString("en-US")} tokens`;
  return {
    id: `memory_note:${n.id}`,
    kind: "memory_note",
    type: "approval",
    tag: "Memory note",
    title: `Remember: “${clip(n.text.replace(/\s+/g, " "), 120)}”`,
    summary: clip(
      `${n.reason ? `${n.reason} ` : ""}${fits ? size : `Over the cap (${size}). Delete or shorten notes on the Memory tab first.`}`,
      SUMMARY_LIMIT,
    ),
    body: [n.text, n.reason ? `Why: ${n.reason}` : null, size].filter(Boolean).join("\n\n"),
    preview: { kind: "text", label: "Note", text: n.text },
    createdAt: n.createdAt.toISOString(),
    tone: fits ? "needs" : "bad",
    agent,
    task: null,
    // The store fills these from the cycle's task when it has one.
    workload: null,
    repos: [],
    href: `/agents/${n.agentId}#memory`,
    actions: {
      primary: { decision: "approve", label: "Remember", feedback: "none", done: "Saved to memory" },
      secondary: { decision: "reject", label: "Discard", feedback: "none", done: "Discarded" },
      reply: null,
    },
    replyPlaceholder: "Edit the note on the agent's Memory tab…",
  };
}

/** A change an agent's self-review proposes to its own instructions or learned notes (AgentSuggestion, pending). */
export interface InboxAgentSuggestionRow {
  id: string;
  agentId: string;
  kind: "instructions" | "notes";
  title: string;
  explanation: string;
  evidence: { type: string; id: string; title: string }[];
  /** instructions: the changed lines with context (lineDiff in agent-self-review.ts). */
  diff: { op: " " | "+" | "-"; text: string }[] | null;
  /** notes: what changes, one line each. */
  noteChanges: string[];
  weakensRestriction: boolean;
  createdAt: string;
}

/** Links for a suggestion's evidence: tasks to their page, notes to Memory, proposals (no page of their own) to the agent's Self-review tab. */
function evidenceLinks(r: InboxAgentSuggestionRow): { label: string; href: string }[] {
  return r.evidence.slice(0, 8).map((e) => ({
    label: `${e.type === "task" ? "Task" : e.type === "proposal" ? "Proposal" : "Note"}: ${clip(e.title, 60)}`,
    href: e.type === "task" ? `/tasks/${e.id}` : e.type === "proposal" ? `/agents/${r.agentId}#self-review` : `/agents/${r.agentId}#memory`,
  }));
}

/**
 * A self-review suggestion → one item: Approve applies it as proposed (to edit it first, open the
 * agent's Self-review tab), Reject takes an optional reason the next review sees. A suggestion that
 * would remove or loosen a restriction is flagged (tone `bad`).
 */
export function agentSuggestionItem(r: InboxAgentSuggestionRow, agent: InboxAgentRef | null): InboxItem {
  const what = r.kind === "instructions" ? "Edit its instructions" : "Tidy its learned notes";
  const warning = r.weakensRestriction ? `⚠ This removes or loosens a restriction${r.kind === "instructions" ? " in the instructions" : ""}. Check it carefully. ` : "";
  const evidence = r.evidence.length ? `Evidence: ${r.evidence.map((e) => `${e.type} “${clip(e.title, 60)}”`).join(", ")}.` : "";
  const diffText = r.diff ? r.diff.map((l) => `${l.op} ${l.text}`).join("\n") : null;
  return {
    id: `agent_suggestion:${r.id}`,
    kind: "agent_suggestion",
    type: "approval",
    tag: r.weakensRestriction ? "Self-review · loosens a rule" : "Self-review",
    title: `${what}: ${clip(r.title, 110)}`,
    summary: clip(`${warning}${r.explanation}`, SUMMARY_LIMIT),
    body: [
      warning ? warning.trim() : null,
      r.explanation,
      diffText ? `Proposed change to the instructions:\n\n\`\`\`diff\n${diffText}\n\`\`\`` : null,
      r.noteChanges.length ? `Proposed change to the learned notes:\n${r.noteChanges.map((c) => `- ${c}`).join("\n")}` : null,
      evidence || null,
      "Approve applies it as shown. To edit it first, open the agent's Self-review tab. Rejecting (with an optional reason) stops the agent proposing it again without new evidence.",
    ].filter(Boolean).join("\n\n"),
    preview: r.diff ? { kind: "diff", label: "Instructions", lines: r.diff } : r.noteChanges.length ? { kind: "text", label: "Notes", text: r.noteChanges.join("\n") } : evidenceLinks(r).length ? { kind: "links", items: evidenceLinks(r) } : null,
    createdAt: r.createdAt,
    tone: r.weakensRestriction ? "bad" : "needs",
    agent,
    task: null,
    workload: null,
    repos: [],
    href: `/agents/${r.agentId}#self-review`,
    actions: {
      primary: { decision: "approve", label: "Approve", feedback: "none", done: "Applied" },
      secondary: { decision: "reject", label: "Reject", feedback: "optional", done: "Rejected" },
      reply: null,
    },
    replyPlaceholder: "Why not? The agent's next review sees your reason…",
  };
}

/** A writing rule proposed for the Voice skill from an edit or feedback (VoiceSuggestion, pending). */
export interface InboxVoiceRuleRow {
  id: string;
  origin: string;
  rule: string;
  reason: string | null;
  taskId: string | null;
  taskTitle: string | null;
  /** "-"/"+" lines of the user's edit, or their feedback. */
  evidence: string | null;
  /** Characters of the skill after the rule is added, and the ~1 page limit. */
  charsAfter: number;
  limit: number;
  createdAt: string;
}

/** A proposed Voice rule → one item: Save rule (optionally edited in the box) or Dismiss. */
export function voiceRuleItem(r: InboxVoiceRuleRow): InboxItem {
  const over = r.charsAfter > r.limit;
  const size = `Voice skill would be ${r.charsAfter.toLocaleString("en-US")} / ${r.limit.toLocaleString("en-US")} characters`;
  const from = r.origin === "feedback" ? "From your feedback" : "From your edit";
  return {
    id: `voice_rule:${r.id}`,
    kind: "voice_rule",
    type: "approval",
    tag: "Voice rule",
    title: `Add to your voice: “${clip(r.rule, 120)}”`,
    summary: clip(`${from}${r.taskTitle ? ` on “${r.taskTitle}”` : ""}. ${r.reason ? `${r.reason} ` : ""}${over ? `Over the ~1 page limit (${size}). Tidy the skill on Skills → Voice.` : size}.`, SUMMARY_LIMIT),
    body: [
      `Proposed change to the Voice skill (under “Learned from edits”):\n+ ${r.rule}`,
      r.reason ? `Why: ${r.reason}` : null,
      r.evidence ? `${r.origin === "feedback" ? "Your feedback" : "Your edit"}:\n${r.evidence}` : null,
      size,
      "Type a different wording in the box to save that instead.",
    ].filter(Boolean).join("\n\n"),
    preview: { kind: "text", label: "Rule", text: r.rule },
    createdAt: r.createdAt,
    tone: over ? "bad" : "needs",
    agent: null,
    task: null,
    // The store fills these from the task the rule came from.
    workload: null,
    repos: [],
    href: r.taskId ? `/tasks/${r.taskId}` : "/skills/voice",
    actions: {
      primary: { decision: "approve", label: "Save rule", feedback: "optional", done: "Saved to your voice" },
      secondary: { decision: "reject", label: "Dismiss", feedback: "none", done: "Dismissed" },
      reply: null,
    },
    replyPlaceholder: "Optional: reword the rule before saving…",
  };
}

/** A pending approval request an approval rule raised (src/lib/approval-rules.ts). */
export interface InboxRuleApprovalRow {
  id: string;
  action: string;
  /** "Post publicly", "Push to a protected branch", … */
  actionLabel: string;
  phase: string;
  title: string;
  details: string | null;
  reason: string;
  /** What rejecting does (APPROVAL_ACTION_META[action].onReject). */
  onReject: string;
  alwaysAllow?: AlwaysAllowTarget | null;
  /** The request's payload; an external tool's ({ server, tool, args }) is shown field by field. */
  payload?: unknown;
  requestedAt: Date;
}

/** Text as a Markdown code block it can't break out of, so what is approved shows exactly as written. */
function verbatimBlock(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/** A pending approval request → one item. Reject asks for a reason, which goes back to the agent. */
export function ruleApprovalItem(r: InboxRuleApprovalRow, task: InboxTaskRow | null, agent: InboxAgentRef | null): InboxItem {
  const when = r.phase === "before_run" ? "before it starts" : r.phase === "before_push" ? "before pushing" : "before going ahead";
  const view = r.action === "external_tool" ? externalCallView(r.payload) : null;
  const who = agent?.name ?? "The agent";
  return {
    id: `rule_approval:${r.id}`,
    kind: "rule_approval",
    type: "approval",
    tag: `Rule · ${r.actionLabel}`,
    title: view?.title ?? r.title,
    summary: view
      ? clip(`${who} is asking your permission to do this${task ? ` while working on “${task.title}”` : ""}. It hasn't happened yet.`, SUMMARY_LIMIT)
      : clip(`Why: ${r.reason}. ${task ? `“${task.title}” is waiting ${when}.` : ""}`, SUMMARY_LIMIT),
    body: [
      r.details ? `What will happen:\n\n${verbatimBlock(clip(r.details, BODY_LIMIT))}` : null,
      `Why you're asked: ${r.reason}.`,
      `If you reject: ${r.onReject}`,
    ].filter(Boolean).join("\n\n"),
    preview: r.details ? { kind: "text", label: "What will happen", text: clip(r.details, 600) } : null,
    createdAt: new Date(r.requestedAt).toISOString(),
    tone: "needs",
    agent,
    task: task ? taskRef(task) : null,
    ...taskFacets(task),
    href: task ? `/tasks/${task.id}#approvals` : "/settings/approvals",
    alwaysAllow: r.alwaysAllow ?? null,
    call: view ? {
      server: view.server,
      tool: view.tool,
      fields: view.fields,
      approve: `${who} may do this once, with exactly the details below.${task ? ` “${task.title}” then carries on.` : ""}`,
      reject: r.onReject,
      why: r.reason,
    } : null,
    actions: {
      primary: { decision: "approve", label: "Approve", feedback: "optional", done: "Approved" },
      secondary: { decision: "reject", label: "Reject", feedback: "required", done: "Rejected" },
      reply: task ? { decision: "reply", label: "Reply", feedback: "required", done: "Reply sent" } : null,
    },
    replyPlaceholder: "A note for the agent (required to reject)…",
  };
}

/** A pending assistant-chat action (AssistantAction, pending, current generation, not expired). */
export interface InboxChatActionRow {
  id: string;
  toolName: string;
  input: unknown;
  summary: ActionSummary | null;
  createdAt: Date | string;
  conversation: { id: string; title: string; source: string };
}

const CHAT_SOURCE_LABEL: Record<string, string> = { app: "Assistant chat", slack: "Slack thread", webhook: "Webhook run" };

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function aliasOfRepo(r: unknown): string | null {
  if (typeof r === "string" && r.trim()) return deriveAlias(r.trim());
  if (isObj(r)) {
    if (typeof r.alias === "string" && r.alias.trim()) return r.alias.trim();
    if (typeof r.url === "string" && r.url.trim()) return deriveAlias(r.url.trim());
  }
  return null;
}

/**
 * What a chat action touches, from its (normalised) tool input: the workloads and repo aliases
 * of the tasks it creates, the repository it changes, and the ids of existing tasks it acts on
 * (the store looks those up for their workload / repos).
 */
export function chatActionTargets(toolName: string, input: unknown): { workloads: string[]; repos: string[]; taskIds: string[] } {
  const workloads = new Set<string>();
  const repos = new Set<string>();
  const taskIds = new Set<string>();
  if (isObj(input)) {
    if (Array.isArray(input.tasks)) {
      for (const t of input.tasks) {
        if (!isObj(t)) continue;
        const rs = (Array.isArray(t.repos) ? t.repos : []).map(aliasOfRepo).filter((a): a is string => !!a);
        rs.forEach((a) => repos.add(a));
        const w = typeof t.workload === "string" && t.workload.trim() ? t.workload.trim() : rs.length ? "coding" : null;
        if (w) workloads.add(w);
      }
    }
    if (/_repositor(y|ies)$/.test(toolName)) {
      const alias = typeof input.alias === "string" && input.alias.trim() ? input.alias.trim() : typeof input.url === "string" ? aliasOfRepo(input.url) : null;
      if (alias) repos.add(alias);
      workloads.add("coding");
    }
    if (/task/.test(toolName)) {
      for (const k of ["id", "taskId"]) if (typeof input[k] === "string" && input[k]) taskIds.add(input[k] as string);
      for (const k of ["ids", "taskIds"]) if (Array.isArray(input[k])) for (const id of input[k] as unknown[]) if (typeof id === "string" && id) taskIds.add(id);
    }
  }
  return { workloads: [...workloads], repos: [...repos], taskIds: [...taskIds] };
}

/** The one workload of a set (null when none, or several — "All" still shows it). */
export function singleWorkload(workloads: readonly (string | null | undefined)[]): string | null {
  const set = new Set(workloads.filter((w): w is string => !!w));
  return set.size === 1 ? [...set][0] : null;
}

/**
 * A pending chat action → one item. Approve / Reject do exactly what the card's buttons in the
 * chat do (src/lib/chat-action-decisions.ts); the result is posted back into the conversation.
 * `facets` are the workload / repos the store resolved (chatActionTargets() + task lookups).
 */
export function chatActionItem(a: InboxChatActionRow, facets: { workload: string | null; repos: string[] } = { workload: null, repos: [] }): InboxItem {
  const summary = a.summary ?? { title: a.toolName, lines: [], destructive: false, count: 1 };
  const destructive = summary.destructive === true;
  const lines = summary.lines ?? [];
  const convTitle = a.conversation.title || "New conversation";
  const href = `/chat?c=${encodeURIComponent(a.conversation.id)}`;
  const shown = lines.slice(0, 3).join(" · ");
  const n = summary.count > 1 ? summary.count : null;
  // A call to a connected server: its arguments are shown exactly as they'd be sent, not as Markdown.
  const outside = a.toolName === CALL_CONNECTED_TOOL || a.toolName === LIST_CONNECTED_TOOLS;
  return {
    id: `chat_action:${a.id}`,
    kind: "chat_action",
    type: "approval",
    tag: destructive ? "Chat action · can't be undone" : "Chat action",
    title: summary.title,
    summary: clip(`${shown ? `${shown}${lines.length > 3 ? ` · +${lines.length - 3} more` : ""}. ` : ""}From “${convTitle}”.`, SUMMARY_LIMIT),
    body: [
      lines.length ? `${destructive ? "What will be deleted or changed (can't be undone)" : "What will happen"}:\n${outside ? verbatimBlock(lines.join("\n")) : lines.map((l) => `- ${l}`).join("\n")}` : null,
      `Prepared by the assistant in “${convTitle}” (${CHAT_SOURCE_LABEL[a.conversation.source] ?? "chat"}). Approving runs it and posts the result back into that conversation; rejecting changes nothing.`,
    ].filter(Boolean).join("\n\n"),
    preview: lines.length ? { kind: "text", label: destructive ? "Will delete / change" : "Will do", text: clip(lines.slice(0, 8).join("\n") + (lines.length > 8 ? `\n… and ${lines.length - 8} more` : ""), 900) } : null,
    createdAt: new Date(a.createdAt).toISOString(),
    tone: destructive ? "bad" : "needs",
    agent: null,
    task: null,
    workload: facets.workload,
    repos: facets.repos,
    conversation: { id: a.conversation.id, title: convTitle, href, source: a.conversation.source },
    destructive,
    href,
    actions: {
      primary: { decision: "approve", label: n && !destructive ? `Approve ${n}` : "Approve", feedback: "none", done: "Approved" },
      secondary: { decision: "reject", label: "Reject", feedback: "none", done: "Rejected" },
      reply: null,
    },
    replyPlaceholder: "Reply in the chat to change what the assistant prepared…",
  };
}

/**
 * The item(s) for a task row. awaiting_approval → its team stage or tool request (a request
 * that is already downloading needs nothing from the user, so no item); finished and
 * unreviewed → a review. The caller has already decided the row needs the user.
 */
export function itemsForTask(row: InboxTaskRow, agent: InboxAgentRef | null): InboxItem[] {
  if (row.status === "awaiting_approval") {
    const out = [teamStageItem(row, agent), toolRequestItem(row, agent)].filter((x): x is InboxItem => x !== null);
    return out;
  }
  return [reviewItem(row, agent)];
}

// ---------------------------------------------------------------------------------------
// Ids, sorting, filtering, counts
// ---------------------------------------------------------------------------------------

export function parseInboxId(id: unknown): { kind: InboxKind; ref: string } | null {
  if (typeof id !== "string") return null;
  const i = id.indexOf(":");
  if (i <= 0) return null;
  const kind = id.slice(0, i) as InboxKind;
  const ref = id.slice(i + 1).trim();
  if (!INBOX_KINDS.includes(kind) || !ref) return null;
  return { kind, ref };
}

export function isInboxType(v: unknown): v is InboxType {
  return typeof v === "string" && (INBOX_TYPES as readonly string[]).includes(v);
}

export function isInboxDecision(v: unknown): v is InboxDecision {
  return typeof v === "string" && (INBOX_DECISIONS as readonly string[]).includes(v);
}

/** Whether an item is urgent (a run flagged as urgent) — those come first. */
export const isUrgentItem = (item: Pick<InboxItem, "level">): boolean => item.level === "urgent";

/** Whether an item waits on the user. False for an update, which is only there to be read. */
export const needsDecision = (item: Pick<InboxItem, "type">): boolean => item.type !== "update";

/** Urgent items first, then newest first, and updates after everything that needs a decision; ties by id so the order is stable between polls. */
export function sortInbox(items: InboxItem[]): InboxItem[] {
  return [...items].sort((a, b) => {
    const d = Number(needsDecision(b)) - Number(needsDecision(a));
    if (d !== 0) return d;
    const u = Number(isUrgentItem(b)) - Number(isUrgentItem(a));
    if (u !== 0) return u;
    return b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : a.id < b.id ? -1 : 1;
  });
}

/** The "From" chip key: an agent id, or "tasks" for items no agent owns. */
export const TASKS_SOURCE = "tasks";
export const sourceKeyOf = (item: InboxItem): string => item.agent?.id ?? TASKS_SOURCE;

export interface InboxFilter {
  type?: InboxType | "all" | null;
  source?: string | null;
  /** A workload id ("coding", "general", …): items of that workload only. */
  workload?: string | null;
  /** A repo alias: items about that repo only (items with no repo are left out). */
  repo?: string | null;
  /** Unread items only. */
  unread?: boolean | null;
  /** Item ids the unread filter leaves in although they're read (the page: ones opened while it's on). */
  keep?: ReadonlySet<string> | null;
}

const isAll = (v: string | null | undefined) => !v || v === "all";

export function filterInbox(items: InboxItem[], f: InboxFilter): InboxItem[] {
  return items.filter((it) =>
    (isAll(f.type) || it.type === f.type)
    && (isAll(f.source) || sourceKeyOf(it) === f.source)
    && (isAll(f.workload) || it.workload === f.workload)
    && (isAll(f.repo) || (it.repos ?? []).includes(f.repo!))
    && (!f.unread || !it.read || !!f.keep?.has(it.id)));
}

// ---------------------------------------------------------------------------------------
// Where an item is shown
// ---------------------------------------------------------------------------------------

/** The Inbox, or a tab on the agent's page. */
export type InboxPlace = "inbox" | "approvals" | "memory";

/** Kinds that wait on the page of the agent they come from, and not in the Inbox. */
const AGENT_PAGE_KINDS: Partial<Record<InboxKind, InboxPlace>> = { proposal: "approvals", memory_note: "memory" };

/**
 * Where an item waits for its decision. Without an agent there is no page to put it on, so a
 * proposal left by the removed repo scans (or by a deleted agent) stays in the Inbox.
 */
export function placeOf(item: Pick<InboxItem, "kind" | "agent">): InboxPlace {
  return (item.agent && AGENT_PAGE_KINDS[item.kind]) || "inbox";
}

/** Whether an item is part of the Inbox: its list, counts and badge. */
export const isInInbox = (item: Pick<InboxItem, "kind" | "agent">): boolean => placeOf(item) === "inbox";

/** Whether an item is on its agent's Approvals tab. */
const isOnApprovalsTab = (it: InboxItem): boolean => (it.type === "approval" || it.type === "proposal") && placeOf(it) !== "memory";

/**
 * What an agent is waiting for the user to approve (the Approvals tab on its page): its proposals
 * and planned tasks, which are only there, and its approvals, which the Inbox has too. Not
 * finished work to review, and not memory notes (the Memory tab).
 */
export function agentApprovals(items: InboxItem[], agentId: string): InboxItem[] {
  return items.filter((it) => it.agent?.id === agentId && isOnApprovalsTab(it));
}

/**
 * The Inbox tab on an agent's page: what the Inbox holds from this agent that isn't on its
 * Approvals tab, so flagged runs and questions (`AgentWaiting.other`) and its latest update.
 */
export function agentInboxItems(items: InboxItem[], agentId: string): InboxItem[] {
  return items.filter((it) => it.agent?.id === agentId && it.type !== "review" && isInInbox(it) && !isOnApprovalsTab(it));
}

/** Whether any filter narrows the list (the header then says "3 of 12"). */
export function hasActiveFilter(f: InboxFilter): boolean {
  return !isAll(f.type) || !isAll(f.source) || !isAll(f.workload) || !isAll(f.repo) || !!f.unread;
}

/** The Workload filter's options: the enabled workloads (in their order), each with its count. */
export function inboxWorkloads(items: InboxItem[], enabled: readonly { id: string; label: string }[]): { id: string; label: string; count: number }[] {
  return enabled.map((w) => ({ id: w.id, label: w.label, count: items.filter((it) => it.workload === w.id).length }));
}

/** The Repository filter's options: every repo alias in the items, by count then name. */
export function inboxRepos(items: InboxItem[]): { alias: string; count: number }[] {
  const m = new Map<string, number>();
  for (const it of items) for (const r of new Set(it.repos ?? [])) m.set(r, (m.get(r) ?? 0) + 1);
  return [...m.entries()].map(([alias, count]) => ({ alias, count })).sort((a, b) => b.count - a.count || a.alias.localeCompare(b.alias));
}

/** The Repository filter applies to coding items: shown with Workload = Coding or All. */
export function showRepoFilter(workload: string | null | undefined): boolean {
  return isAll(workload) || workload === "coding";
}

export interface InboxFilterMenu {
  key: "type" | "workload" | "repo" | "agent";
  label: string;
  value: string | null;
  options: { value: string; label: string; count: number }[];
}

/**
 * The Filter menu: only the filters worth offering. Options with no items are left out (unless
 * picked), and a filter with fewer than two options is too, since it couldn't narrow anything —
 * except Repository, where one repo still separates its items from those without a repo.
 */
export function inboxFilterMenus(
  listing: { items: InboxItem[]; counts: InboxCounts; workloads?: { id: string; label: string; count: number }[]; sources: InboxSource[] },
  f: InboxUrlFilters,
): InboxFilterMenu[] {
  const menu = (key: InboxFilterMenu["key"], label: string, all: InboxFilterMenu["options"], min = 2): InboxFilterMenu | null => {
    const value = f[key];
    const options = all.filter((o) => o.count > 0 || o.value === value);
    if (value && !options.some((o) => o.value === value)) options.push({ value, label: value, count: 0 });
    return value || options.length >= min ? { key, label, value, options } : null;
  };
  return [
    menu("type", "Type", INBOX_TYPES.map((t) => ({ value: t, label: INBOX_TYPE_LABELS[t], count: listing.counts[t] }))),
    menu("workload", "Workload", (listing.workloads ?? []).map((w) => ({ value: w.id, label: w.label, count: w.count }))),
    showRepoFilter(f.workload)
      ? menu("repo", "Repository", inboxRepos(filterInbox(listing.items, { workload: f.workload })).map((r) => ({ value: r.alias, label: r.alias, count: r.count })), 1)
      : null,
    menu("agent", "From", listing.sources.map((s) => ({ value: s.key, label: s.name, count: s.count }))),
  ].filter((m) => m !== null);
}

/** Unread items. */
export function unreadCount(items: InboxItem[]): number {
  return items.reduce((n, it) => n + (it.read ? 0 : 1), 0);
}

// ---------------------------------------------------------------------------------------
// Filters in the URL (?type=&agent=&workload=&repo=&unread=0). Unread is the page's default, so
// only All (unread=0) is spelled out.
// ---------------------------------------------------------------------------------------

export interface InboxUrlFilters {
  type: InboxType | null;
  agent: string | null;
  workload: string | null;
  repo: string | null;
  unread: boolean;
}

/** What the page opens with: the Unread tab, nothing else narrowed. */
export const NO_INBOX_FILTERS: InboxUrlFilters = { type: null, agent: null, workload: null, repo: null, unread: true };

type ParamsLike = { get(name: string): string | null } | Record<string, string | string[] | undefined>;

function param(p: ParamsLike, k: string): string | null {
  const v = typeof (p as { get?: unknown }).get === "function" ? (p as { get(n: string): string | null }).get(k) : (p as Record<string, string | string[] | undefined>)[k];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" && s.trim() && s.trim() !== "all" ? s.trim().slice(0, 200) : null;
}

/** Reads the filters from a query string (unknown types are ignored). */
export function parseInboxFilters(p: ParamsLike): InboxUrlFilters {
  const type = param(p, "type");
  const unread = param(p, "unread");
  return {
    type: isInboxType(type) ? type : null,
    agent: param(p, "agent"),
    workload: param(p, "workload"),
    repo: param(p, "repo"),
    unread: unread !== "0" && unread !== "false",
  };
}

/** The query string for the filters ("" when none), in a stable order. */
export function inboxFilterQuery(f: Partial<InboxUrlFilters>): string {
  const q = new URLSearchParams();
  if (f.type) q.set("type", f.type);
  if (f.agent) q.set("agent", f.agent);
  if (f.workload) q.set("workload", f.workload);
  if (f.repo) q.set("repo", f.repo);
  if (f.unread === false) q.set("unread", "0");
  return q.toString();
}

/** The removable chips for the active filters (label, and which filter to clear). */
export function activeFilterChips(
  f: InboxUrlFilters,
  names: { workload?: (id: string) => string; agent?: (id: string) => string } = {},
): { key: keyof InboxUrlFilters; label: string }[] {
  const out: { key: keyof InboxUrlFilters; label: string }[] = [];
  if (f.unread) out.push({ key: "unread", label: "Unread" });
  if (f.type) out.push({ key: "type", label: INBOX_TYPE_LABELS[f.type] });
  if (f.workload) out.push({ key: "workload", label: `Workload: ${names.workload?.(f.workload) ?? f.workload}` });
  if (f.repo) out.push({ key: "repo", label: `Repo: ${f.repo}` });
  if (f.agent) out.push({ key: "agent", label: `From: ${names.agent?.(f.agent) ?? (f.agent === TASKS_SOURCE ? "Tasks" : f.agent)}` });
  return out;
}

export type InboxCounts = Record<InboxType | "all", number>;

export function inboxCounts(items: InboxItem[]): InboxCounts {
  const c: InboxCounts = { all: items.length, approval: 0, flagged: 0, proposal: 0, review: 0, question: 0, update: 0 };
  for (const it of items) c[it.type]++;
  return c;
}

/** How many of the counted items need the user: everything but updates. */
export const needsYouTotal = (c: InboxCounts): number => c.all - c.update;

export interface InboxSource {
  key: string;
  name: string;
  count: number;
  agent: InboxAgentRef | null;
}

/** The "From" chips: each agent with items (by count, then name), then plain tasks last. */
export function inboxSources(items: InboxItem[]): InboxSource[] {
  const map = new Map<string, InboxSource>();
  for (const it of items) {
    const key = sourceKeyOf(it);
    const cur = map.get(key) ?? { key, name: it.agent?.name ?? "Tasks", count: 0, agent: it.agent };
    cur.count++;
    map.set(key, cur);
  }
  return [...map.values()].sort((a, b) => (a.key === TASKS_SOURCE ? 1 : b.key === TASKS_SOURCE ? -1 : b.count - a.count || a.name.localeCompare(b.name)));
}

/**
 * Open items per agent id: `waiting` on the user's decision (approvals, flagged runs, questions)
 * or finished work to `review`, which holds nothing up.
 */
export function openItemsByAgent(items: InboxItem[], which: "waiting" | "review"): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) if (it.agent && needsDecision(it) && (it.type === "review") === (which === "review")) m.set(it.agent.id, (m.get(it.agent.id) ?? 0) + 1);
  return m;
}

/** What waits on the user's decision for one agent. Each item is in exactly one of the parts. */
export interface AgentWaiting {
  total: number;
  /** On its Approvals tab. */
  approvals: number;
  /** Notes on its Memory tab. */
  memoryNotes: number;
  /** On its Inbox tab, and in the Inbox: runs that flagged their result, questions. */
  other: number;
}

export const NOTHING_WAITING: AgentWaiting = { total: 0, approvals: 0, memoryNotes: 0, other: 0 };

/** What waits on the user per agent id, from every open item (the ones outside the Inbox too). */
export function waitingByAgent(items: InboxItem[]): Map<string, AgentWaiting> {
  const m = new Map<string, AgentWaiting>();
  for (const it of items) {
    if (!it.agent || it.type === "review" || !needsDecision(it)) continue;
    const cur = m.get(it.agent.id) ?? { ...NOTHING_WAITING };
    cur.total++;
    cur[placeOf(it) === "memory" ? "memoryNotes" : isOnApprovalsTab(it) ? "approvals" : "other"]++;
    m.set(it.agent.id, cur);
  }
  return m;
}

/** "Today" / "Yesterday" / "Earlier" — the list's group headings. */
export function dayGroup(iso: string, now: Date = new Date()): "Today" | "Yesterday" | "Earlier" {
  const d = new Date(iso);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= start) return "Today";
  if (d.getTime() >= start - 86_400_000) return "Yesterday";
  return "Earlier";
}

/** Day groups in list order; urgent items (sorted first by sortInbox) get their own "Urgent" group, updates (sorted last) an "Updates" one. */
export function groupByDay(items: InboxItem[], now: Date = new Date()): { label: string; items: InboxItem[] }[] {
  const out: { label: string; items: InboxItem[] }[] = [];
  for (const it of items) {
    const label = isUrgentItem(it) ? "Urgent" : !needsDecision(it) ? INBOX_TYPE_LABELS.update : dayGroup(it.createdAt, now);
    const last = out[out.length - 1];
    if (last && last.label === label) last.items.push(it);
    else out.push({ label, items: [it] });
  }
  return out;
}

/**
 * The page header's summary: "4 unread · 7 need you · 3 to review". With filters on, the
 * first part says how many of them are shown: "3 of 7 need you" ("3 of 8 shown" when updates are among them). Counts by type stay
 * over everything (they label the Type chips). Updates never count as needing the user.
 */
export function inboxSummary(c: InboxCounts, opts: { unread?: number; shown?: number; filtered?: boolean } = {}): string {
  if (c.all === 0) return "Nothing needs you right now.";
  const need = needsYouTotal(c);
  const parts: string[] = [];
  if (opts.unread !== undefined) parts.push(`${opts.unread} unread`);
  if (opts.filtered && opts.shown !== undefined) parts.push(c.update ? `${opts.shown} of ${c.all} shown` : `${opts.shown} of ${c.all} need you`);
  else parts.push(need === 0 ? "nothing needs you" : `${need} need${need === 1 ? "s" : ""} you`);
  if (c.flagged) parts.push(`${c.flagged} flagged`);
  if (c.approval) parts.push(`${c.approval} to approve`);
  if (c.review) parts.push(`${c.review} to review`);
  if (c.proposal) parts.push(`${c.proposal} proposal${c.proposal === 1 ? "" : "s"}`);
  if (c.question) parts.push(`${c.question} question${c.question === 1 ? "" : "s"}`);
  if (c.update) parts.push(`${c.update} update${c.update === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/** The Inbox page's "Always allow this tool" button: an approve that also adds the rule. */
export const ALWAYS_ALLOW_ACTION: InboxActionSpec = { decision: "approve", label: "Always allow this tool", feedback: "optional", done: "Always allowed", alwaysAllow: true };

/** The action spec a decision uses on an item, or null when the item doesn't offer it. */
export function actionFor(item: Pick<InboxItem, "actions">, decision: InboxDecision): InboxActionSpec | null {
  if (decision === "approve") return item.actions.primary;
  if (decision === "reject") return item.actions.secondary;
  return item.actions.reply;
}

/** Client-side check before sending: a required feedback box must have text. */
export function feedbackProblem(spec: InboxActionSpec, feedback: string | null | undefined): string | null {
  if (spec.feedback === "required" && !(feedback ?? "").trim()) {
    return spec.decision === "reply" ? "Write a reply first." : `Say what to change before “${spec.label}”.`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------
// List ⇄ split view (localStorage) and keyboard selection
// ---------------------------------------------------------------------------------------

/** At this width and up the Inbox is a split view (list left, selected item right). */
export const INBOX_SPLIT_MIN_WIDTH = 1280;
export const INBOX_VIEW_KEY = "ctm-inbox-view";
export type InboxViewPref = "list" | "split";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** The remembered toggle; null = never chosen (split on wide screens). Storage that throws → null. */
export function readInboxView(storage: StorageLike | null | undefined): InboxViewPref | null {
  try {
    const v = storage?.getItem(INBOX_VIEW_KEY);
    return v === "list" || v === "split" ? v : null;
  } catch {
    return null;
  }
}

export function writeInboxView(storage: StorageLike | null | undefined, view: InboxViewPref): void {
  try {
    storage?.setItem(INBOX_VIEW_KEY, view);
  } catch {
    // Storage blocked: the toggle still works for this page view.
  }
}

/** Split only on a wide enough viewport, and only if the user hasn't chosen the list. */
export function effectiveInboxView(pref: InboxViewPref | null, width: number): InboxViewPref {
  if (width < INBOX_SPLIT_MIN_WIDTH) return "list";
  return pref ?? "split";
}

export type InboxKeyAction = { type: "move"; delta: 1 | -1 } | { type: "open" } | { type: "toggle_read" } | null;

/** j/k/↑/↓ move the selection, Enter opens it, u marks it unread (or read). Ignored while typing or with a modifier held. */
export function inboxKeyAction(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; targetIsEditable?: boolean }): InboxKeyAction {
  if (e.metaKey || e.ctrlKey || e.altKey || e.targetIsEditable) return null;
  if (e.key === "ArrowDown" || e.key === "j") return { type: "move", delta: 1 };
  if (e.key === "ArrowUp" || e.key === "k") return { type: "move", delta: -1 };
  if (e.key === "Enter") return { type: "open" };
  if (e.key === "u" || e.key === "U") return { type: "toggle_read" };
  return null;
}

/** The next selected id after moving by `delta` (clamped, not wrapping — like a mail list). */
export function moveInboxSelection(ids: string[], current: string | null, delta: number): string | null {
  if (ids.length === 0) return null;
  const i = current ? ids.indexOf(current) : -1;
  if (i < 0) return ids[delta > 0 ? 0 : ids.length - 1];
  return ids[Math.min(ids.length - 1, Math.max(0, i + delta))];
}

/** Keep a selection valid as items come and go: the same id, else the one now at its old place. */
export function reconcileSelection(prevIds: string[], nextIds: string[], current: string | null): string | null {
  if (nextIds.length === 0) return null;
  if (current && nextIds.includes(current)) return current;
  const was = current ? prevIds.indexOf(current) : -1;
  if (was < 0) return nextIds[0];
  return nextIds[Math.min(was, nextIds.length - 1)];
}

/** How long an Approve / Reject waits (collapsed, with Undo) before it is carried out. */
export const UNDO_WINDOW_MS = 5000;

// ---------------------------------------------------------------------------------------
// Read / unread (stored per user in InboxRead by src/lib/inbox-store.ts)
// ---------------------------------------------------------------------------------------

/**
 * How long an item must stay selected in the split view before it counts as read. Long enough
 * that skimming with j/k (a few hundred ms per item) leaves items unread, short enough that
 * actually looking at one marks it — like a mail client's "mark as read after 1–2 s".
 * Clicking it in the list, or pressing Enter, marks it read at once.
 */
export const READ_DWELL_MS = 1500;

/**
 * An item's version for read state: when it last changed. A read mark stores the version it
 * was made at; once the item changes (a task re-enters review after another run, a stage
 * finishes again) its version moves on and it's unread again.
 */
export function inboxItemVersion(item: Pick<InboxItem, "createdAt">): string {
  return item.createdAt;
}

/** Sets `read` on each item from the caller's read marks (item id → version read). */
export function applyReadState(items: InboxItem[], marks: ReadonlyMap<string, string>): InboxItem[] {
  return items.map((it) => ({ ...it, read: marks.get(it.id) === inboxItemVersion(it) }));
}

/** The ids "Mark all as read" marks: the unread items the active filters show. */
export function idsToMarkRead(shown: InboxItem[]): string[] {
  return shown.filter((it) => !it.read).map((it) => it.id);
}
