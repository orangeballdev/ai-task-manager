// The Inbox: everything that needs the user, in one list — team stage approvals and tool
// requests (tasks awaiting_approval), approval requests raised by approval rules ("push to
// main", "post publicly", "send a customer reply" — src/lib/approval-rules.ts), finished tasks
// In Review, agent proposals, memory notes agents want to keep (src/lib/agent-memory.ts), and
// (an extension point, no producer yet) agent questions.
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
// the badge, the agent status and the API/MCP read the same list.
import { awaitingApprovalIndex, parseTeamProgress } from "./team-progress";
import { parseToolRequestState, type ToolRequestItem } from "./agent-packages";
import { recentRowContext } from "./shell";

// ---------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------

/** The filter chips: what kind of attention an item needs. */
export const INBOX_TYPES = ["approval", "proposal", "review", "question"] as const;
export type InboxType = (typeof INBOX_TYPES)[number];

export const INBOX_TYPE_LABELS: Record<InboxType, string> = {
  approval: "Approvals",
  proposal: "Proposals",
  review: "To review",
  question: "Questions",
};

/** Where an item comes from. Each kind maps to one type and one way of deciding it. */
export const INBOX_KINDS = ["team_stage", "tool_request", "rule_approval", "memory_note", "voice_rule", "review", "proposal", "question"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

export const KIND_TYPE: Record<InboxKind, InboxType> = {
  team_stage: "approval",
  tool_request: "approval",
  rule_approval: "approval",
  memory_note: "approval",
  voice_rule: "approval",
  review: "review",
  proposal: "proposal",
  question: "question",
};

/** What a button does: the primary action, the secondary (negative) one, or a free reply. */
export const INBOX_DECISIONS = ["approve", "reject", "reply"] as const;
export type InboxDecision = (typeof INBOX_DECISIONS)[number];

export type InboxTone = "needs" | "review" | "bad";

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
}

/** A compact visual under the summary (the list) and above the body (the detail pane). */
export type InboxPreview =
  | { kind: "steps"; steps: { name: string; state: "done" | "current" | "todo" }[] }
  | { kind: "packages"; items: { label: string; reason: string }[]; note?: string }
  | { kind: "text"; label: string; text: string }
  | { kind: "media"; items: { src: string; caption: string }[] }
  | { kind: "links"; items: { label: string; href: string }[] };

export interface InboxActionSpec {
  decision: InboxDecision;
  label: string;
  /** Whether the feedback box is used: required (e.g. request changes), optional notes, or ignored. */
  feedback: "none" | "optional" | "required";
  /** Past tense for the collapsed item ("Approved", "Changes requested"). */
  done: string;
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
  /** Where "Open" goes: the task page, the agent page or the Suggested page. */
  href: string;
  actions: { primary: InboxActionSpec; secondary: InboxActionSpec; reply: InboxActionSpec | null };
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
  createdAt: Date;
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
  };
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
    href: `/tasks/${row.id}`,
    actions: {
      primary: { decision: "approve", label: "Mark done", feedback: "optional", done: "Marked done" },
      secondary: { decision: "reject", label: "Request changes", feedback: "required", done: "Changes requested" },
      reply: { decision: "reply", label: "Reply", feedback: "required", done: "Follow-up sent" },
    },
    replyPlaceholder: agent ? replyTo(agent, "") : "Ask for a follow-up…",
  };
}

/** A pending proposal from an agent's cycle → one item. */
export function proposalItem(p: InboxProposalRow, agent: InboxAgentRef | null): InboxItem {
  return {
    id: `proposal:${p.id}`,
    kind: "proposal",
    type: "proposal",
    tag: `Proposal · ${p.repoAlias || "no repo"}`,
    title: p.title,
    summary: clip(p.rationale || firstParagraph(p.description), SUMMARY_LIMIT),
    body: clip(p.description, BODY_LIMIT) || null,
    preview: null,
    createdAt: p.createdAt.toISOString(),
    tone: "review",
    agent,
    task: null,
    href: agent ? agent.href : "/suggested-tasks",
    actions: {
      primary: { decision: "approve", label: "Accept", feedback: "none", done: "Accepted" },
      secondary: { decision: "reject", label: "Dismiss", feedback: "optional", done: "Dismissed" },
      reply: null,
    },
    replyPlaceholder: `Why not? ${agent ? `${agent.name} sees` : "The scan sees"} your reason next time…`,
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
      `${n.reason ? `${n.reason} ` : ""}${fits ? size : `Over the cap (${size}) — delete or shorten notes on the Memory tab first.`}`,
      SUMMARY_LIMIT,
    ),
    body: [n.text, n.reason ? `Why: ${n.reason}` : null, size].filter(Boolean).join("\n\n"),
    preview: { kind: "text", label: "Note", text: n.text },
    createdAt: n.createdAt.toISOString(),
    tone: fits ? "needs" : "bad",
    agent,
    task: null,
    href: `/agents/${n.agentId}#memory`,
    actions: {
      primary: { decision: "approve", label: "Remember", feedback: "none", done: "Saved to memory" },
      secondary: { decision: "reject", label: "Discard", feedback: "none", done: "Discarded" },
      reply: null,
    },
    replyPlaceholder: "Edit the note on the agent's Memory tab…",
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
    summary: clip(`${from}${r.taskTitle ? ` on “${r.taskTitle}”` : ""}. ${r.reason ? `${r.reason} ` : ""}${over ? `Over the ~1 page limit (${size}) — tidy the skill on Skills → Voice.` : size}.`, SUMMARY_LIMIT),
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
  requestedAt: Date;
}

/** A pending approval request → one item. Reject asks for a reason, which goes back to the agent. */
export function ruleApprovalItem(r: InboxRuleApprovalRow, task: InboxTaskRow | null, agent: InboxAgentRef | null): InboxItem {
  const when = r.phase === "before_run" ? "before it starts" : r.phase === "before_push" ? "before pushing" : "before going ahead";
  return {
    id: `rule_approval:${r.id}`,
    kind: "rule_approval",
    type: "approval",
    tag: `Rule · ${r.actionLabel}`,
    title: r.title,
    summary: clip(`Why: ${r.reason}. ${task ? `“${task.title}” is waiting ${when}.` : ""}`, SUMMARY_LIMIT),
    body: [
      r.details ? `What will happen:\n${clip(r.details, BODY_LIMIT)}` : null,
      `Why you're asked: ${r.reason}.`,
      `If you reject: ${r.onReject}`,
    ].filter(Boolean).join("\n\n"),
    preview: r.details ? { kind: "text", label: "What will happen", text: clip(r.details, 600) } : null,
    createdAt: new Date(r.requestedAt).toISOString(),
    tone: "needs",
    agent,
    task: task ? taskRef(task) : null,
    href: task ? `/tasks/${task.id}#approvals` : "/settings/approvals",
    actions: {
      primary: { decision: "approve", label: "Approve", feedback: "optional", done: "Approved" },
      secondary: { decision: "reject", label: "Reject", feedback: "required", done: "Rejected" },
      reply: task ? { decision: "reply", label: "Reply", feedback: "required", done: "Reply sent" } : null,
    },
    replyPlaceholder: "A note for the agent (required to reject)…",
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

/** Newest first; ties by id so the order is stable between polls. */
export function sortInbox(items: InboxItem[]): InboxItem[] {
  return [...items].sort((a, b) => (b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : a.id < b.id ? -1 : 1));
}

/** The "From" chip key: an agent id, or "tasks" for items no agent owns. */
export const TASKS_SOURCE = "tasks";
export const sourceKeyOf = (item: InboxItem): string => item.agent?.id ?? TASKS_SOURCE;

export interface InboxFilter {
  type?: InboxType | "all" | null;
  source?: string | null;
}

export function filterInbox(items: InboxItem[], f: InboxFilter): InboxItem[] {
  return items.filter((it) => (!f.type || f.type === "all" || it.type === f.type) && (!f.source || f.source === "all" || sourceKeyOf(it) === f.source));
}

export type InboxCounts = Record<InboxType | "all", number>;

export function inboxCounts(items: InboxItem[]): InboxCounts {
  const c: InboxCounts = { all: items.length, approval: 0, proposal: 0, review: 0, question: 0 };
  for (const it of items) c[it.type]++;
  return c;
}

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

/** Open items per agent id — the "Needs you" half of the agent status. */
export function openItemsByAgent(items: InboxItem[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) if (it.agent) m.set(it.agent.id, (m.get(it.agent.id) ?? 0) + 1);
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

export function groupByDay(items: InboxItem[], now: Date = new Date()): { label: string; items: InboxItem[] }[] {
  const out: { label: string; items: InboxItem[] }[] = [];
  for (const it of items) {
    const label = dayGroup(it.createdAt, now);
    const last = out[out.length - 1];
    if (last && last.label === label) last.items.push(it);
    else out.push({ label, items: [it] });
  }
  return out;
}

/** The page header's summary: "7 need you · 3 to review". */
export function inboxSummary(c: InboxCounts): string {
  if (c.all === 0) return "Nothing needs you right now.";
  const parts = [`${c.all} need${c.all === 1 ? "s" : ""} you`];
  if (c.approval) parts.push(`${c.approval} to approve`);
  if (c.review) parts.push(`${c.review} to review`);
  if (c.proposal) parts.push(`${c.proposal} proposal${c.proposal === 1 ? "" : "s"}`);
  if (c.question) parts.push(`${c.question} question${c.question === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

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

export type InboxKeyAction = { type: "move"; delta: 1 | -1 } | { type: "open" } | null;

/** j/k/↑/↓ move the selection, Enter opens it. Ignored while typing or with a modifier held. */
export function inboxKeyAction(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; targetIsEditable?: boolean }): InboxKeyAction {
  if (e.metaKey || e.ctrlKey || e.altKey || e.targetIsEditable) return null;
  if (e.key === "ArrowDown" || e.key === "j") return { type: "move", delta: 1 };
  if (e.key === "ArrowUp" || e.key === "k") return { type: "move", delta: -1 };
  if (e.key === "Enter") return { type: "open" };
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
