// Pending approvals in the assistant chat — pure, so it's unit-tested without a browser
// (src/lib/__tests__/assistant-approvals.test.ts). Everything here is derived from the stored
// action records (AssistantAction rows → publicAction() → ChatAction), never from what the
// page happened to see stream by, so the state survives a reload and reopening a conversation:
//
//   - approvalState(): the state badge an Approve / Reject card shows (Waiting for your
//     approval / Running / Approved / Auto-approved / Rejected / Failed / Expired);
//   - pendingApprovals() / pendingBanner(): which actions still wait, and the sticky
//     "2 actions waiting for approval" bar above the chat input (Review, Approve all /
//     Reject all with bulkDecisionConfirm());
//   - actionsForTurn(): the actions one assistant turn prepared, shown together as one
//     grouped card after that turn's text;
//   - approvalOutcome(): the result a decided card shows in place ("Approved · 3 tasks
//     created", "Rejected · nothing was changed", "Failed · …");
//   - pendingSendHint(): the hint above the input after the user sends a message past them;
//   - chatApprovalsBadge(): the indicator on the Assistant nav entry. (In the Inbox, each
//     pending action is an item of its own — chat_action in src/lib/inbox.ts.)
//
// A pending action expires ACTION_EXPIRY_MS after it was proposed: the card then says
// "Expired" instead of waiting forever, and the server refuses to run it (claimAction()).
import { timeAgo } from "./shell";
import { tasksInResult } from "./assistant";

/** How long a prepared action can wait for Approve / Reject before it expires. */
export const ACTION_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** The fields of an action (publicAction() / ChatAction) the derivation needs. */
export interface ApprovalActionLike {
  id: string;
  toolName: string;
  status: string;
  summary: { title: string; destructive?: boolean; count?: number } | null;
  autoApproved?: boolean;
  createdAt: string;
  decidedAt: string | null;
  /** Set by publicAction(); older servers leave it out (then createdAt + ACTION_EXPIRY_MS). */
  expiresAt?: string | null;
}

export type ApprovalState = "pending" | "running" | "approved" | "auto_approved" | "rejected" | "failed" | "expired";

export type ApprovalTone = "needs" | "running" | "ok" | "muted" | "blocked";

export const APPROVAL_STATE_META: Record<ApprovalState, { label: string; tone: ApprovalTone; resolved: boolean }> = {
  pending: { label: "Waiting for your approval", tone: "needs", resolved: false },
  running: { label: "Running", tone: "running", resolved: false },
  approved: { label: "Approved", tone: "ok", resolved: true },
  auto_approved: { label: "Auto-approved", tone: "ok", resolved: true },
  rejected: { label: "Rejected", tone: "muted", resolved: true },
  failed: { label: "Failed", tone: "blocked", resolved: true },
  expired: { label: "Expired", tone: "muted", resolved: true },
};

function ms(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** When a pending action stops being approvable (ISO), from its createdAt. */
export function actionExpiresAt(createdAt: Date | string): string {
  const t = typeof createdAt === "string" ? Date.parse(createdAt) : createdAt.getTime();
  return new Date((Number.isFinite(t) ? t : 0) + ACTION_EXPIRY_MS).toISOString();
}

/** The cut-off for the store: actions proposed before it can no longer be approved. */
export function expiryCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - ACTION_EXPIRY_MS);
}

/** A still-pending action past its expiry (decided actions never expire). */
export function isActionExpired(a: Pick<ApprovalActionLike, "status" | "createdAt" | "expiresAt">, now: Date = new Date()): boolean {
  if (a.status !== "pending") return false;
  const expires = ms(a.expiresAt) ?? (ms(a.createdAt) !== null ? ms(a.createdAt)! + ACTION_EXPIRY_MS : null);
  return expires !== null && now.getTime() >= expires;
}

/** The state an action's card shows. Unknown statuses read as Failed rather than pending. */
export function approvalState(a: ApprovalActionLike, now: Date = new Date()): ApprovalState {
  switch (a.status) {
    case "pending":
      return isActionExpired(a, now) ? "expired" : "pending";
    case "running":
      return "running";
    case "executed":
      return a.autoApproved ? "auto_approved" : "approved";
    case "rejected":
      return "rejected";
    case "expired":
      return "expired";
    default:
      return "failed";
  }
}

/** The time next to the badge: "Requested 5 min ago", "Approved 2 h ago", "Expired 1 day ago". */
export function approvalTimeLabel(a: ApprovalActionLike, now: Date = new Date()): string {
  const state = approvalState(a, now);
  if (state === "expired") {
    const at = a.expiresAt ?? actionExpiresAt(a.createdAt);
    return `Expired ${timeAgo(at, now)}`;
  }
  if (state === "pending" || state === "running" || !a.decidedAt) return `Requested ${timeAgo(a.createdAt, now)}`;
  const verb = state === "failed" ? "Failed" : APPROVAL_STATE_META[state].label;
  return `${verb} ${timeAgo(a.decidedAt, now)}`;
}

/** Actions still waiting for Approve / Reject (not expired), oldest first. */
export function pendingApprovals<A extends ApprovalActionLike>(actions: readonly A[], now: Date = new Date()): A[] {
  return actions
    .filter((a) => approvalState(a, now) === "pending")
    .sort((x, y) => (ms(x.createdAt) ?? 0) - (ms(y.createdAt) ?? 0));
}

/** "1 action waiting for approval" / "3 actions waiting for approval". */
export function pendingHeading(count: number): string {
  return `${count} action${count === 1 ? "" : "s"} waiting for approval`;
}

export interface PendingBannerItem {
  id: string;
  title: string;
  destructive: boolean;
  /** "Approve 3" on a bulk create, else "Approve". */
  approveLabel: string;
}

export interface PendingBannerView {
  count: number;
  heading: string;
  items: PendingBannerItem[];
  /** The first (oldest) pending action — where Review scrolls to. */
  firstId: string;
  /** Approve all / Reject all are offered (more than one action waits). */
  bulk: boolean;
  /** Approve / Reject are shown but disabled (a reply is streaming, a decision is on its way). */
  disabled: boolean;
}

/**
 * The sticky bar above the chat input: shown while any action in the conversation is
 * unresolved, null (hidden) once nothing is pending. A decision being sent hides its row
 * already (its card shows "Running"), and disables the rest until it finishes.
 */
export function pendingBanner(
  actions: readonly ApprovalActionLike[],
  opts: { now?: Date; decidingId?: string | null; decidingIds?: readonly string[]; busy?: boolean; loading?: boolean } = {},
): PendingBannerView | null {
  if (opts.loading) return null;
  const deciding = new Set([...(opts.decidingIds ?? []), ...(opts.decidingId ? [opts.decidingId] : [])]);
  const pending = pendingApprovals(actions, opts.now).filter((a) => !deciding.has(a.id));
  if (!pending.length) return null;
  return {
    count: pending.length,
    heading: pendingHeading(pending.length),
    firstId: pending[0].id,
    bulk: pending.length > 1,
    items: pending.map((a) => ({
      id: a.id,
      title: a.summary?.title || a.toolName,
      destructive: a.summary?.destructive ?? false,
      approveLabel: !a.summary?.destructive && (a.summary?.count ?? 1) > 1 ? `Approve ${a.summary!.count}` : "Approve",
    })),
    disabled: !!opts.busy || deciding.size > 0,
  };
}

/**
 * The subtle hint above the input after the user sent a message while actions were still
 * waiting (they might think the new message answered them). Null when there's nothing to say.
 */
export function pendingSendHint(pendingCount: number, sentWhilePending: boolean): string | null {
  if (!sentWhilePending || pendingCount <= 0) return null;
  return pendingCount === 1
    ? "An action above is still waiting for your approval — your message didn't approve it."
    : `${pendingCount} actions above are still waiting for your approval — your message didn't approve them.`;
}

/** The id a card is rendered with, for "Jump to". */
export function approvalCardDomId(actionId: string): string {
  return `approval-${actionId}`;
}

/** How long "Jump to" highlights the card it scrolled to. */
export const JUMP_HIGHLIGHT_MS = 2000;

// ---------------------------------------------------------------------------------------
// Outside the chat (the app shell)
// ---------------------------------------------------------------------------------------

/** Pending chat approvals for the shell: how many, and where to go to decide them. */
export interface ChatApprovalsSummary {
  count: number;
  /** The conversation holding the oldest pending action (/chat?c=…), or /chat. */
  href: string;
}

export const NO_CHAT_APPROVALS: ChatApprovalsSummary = { count: 0, href: "/chat" };

/** Builds the summary from pending rows (oldest first): { conversationId }[]. */
export function chatApprovalsSummary(rows: readonly { conversationId: string }[]): ChatApprovalsSummary {
  if (!rows.length) return NO_CHAT_APPROVALS;
  return { count: rows.length, href: `/chat?c=${encodeURIComponent(rows[0].conversationId)}` };
}

/**
 * The orange count on the Assistant nav entry: shown while chat actions wait, except on the
 * chat page itself, where the sticky banner and the conversation list already say so.
 */
export function chatApprovalsBadge(summary: ChatApprovalsSummary | null | undefined, activeNav: string | null): { count: number; label: string } | null {
  const count = summary?.count ?? 0;
  if (count <= 0 || activeNav === "chat") return null;
  return { count, label: pendingHeading(count) };
}

// ---------------------------------------------------------------------------------------
// Bulk decisions, grouping and outcomes
// ---------------------------------------------------------------------------------------

/** What "Approve all" / "Reject all" asks before going ahead: a heading and one line per action. */
export function bulkDecisionConfirm(items: readonly Pick<PendingBannerItem, "title" | "destructive">[], decision: "approve" | "reject"): { heading: string; lines: string[]; confirmLabel: string; destructive: boolean } {
  const n = items.length;
  const destructive = decision === "approve" && items.some((i) => i.destructive);
  return {
    heading: decision === "approve"
      ? `Approve all ${n} action${n === 1 ? "" : "s"}? ${destructive ? "Some can't be undone." : "They run one after another."}`
      : `Reject all ${n} action${n === 1 ? "" : "s"}? Nothing will be changed.`,
    lines: items.map((i) => `${decision === "approve" ? (i.destructive ? "Will run (can't be undone): " : "Will run: ") : "Won't run: "}${i.title}`),
    confirmLabel: decision === "approve" ? `Approve ${n}` : `Reject ${n}`,
    destructive,
  };
}

/**
 * The actions one assistant turn prepared, in the order its tool calls made them — the ids its
 * tool rows point at (awaitingActionId), matched to the stored actions. Two or more render as
 * one grouped card after the turn's text instead of a card under each tool row.
 */
export function actionsForTurn<A extends { id: string }>(awaitingIds: readonly (string | undefined | null)[], actions: readonly A[]): A[] {
  const byId = new Map(actions.map((a) => [a.id, a]));
  const out: A[] = [];
  const seen = new Set<string>();
  for (const id of awaitingIds) {
    if (!id || seen.has(id)) continue;
    const a = byId.get(id);
    if (a) {
      out.push(a);
      seen.add(id);
    }
  }
  return out;
}

function resultError(result: unknown): string | null {
  if (result && typeof result === "object" && typeof (result as { error?: unknown }).error === "string") return (result as { error: string }).error;
  return null;
}

const DONE_VERB: [RegExp, string][] = [
  [/^delete_/, "deleted"],
  [/^remove_/, "removed"],
  [/^cancel_/, "cancelled"],
  [/^(create|add)_/, "created"],
  [/^(update|move|rename)_/, "updated"],
  [/^start_/, "started"],
];

/**
 * What a decided card (and the Inbox, after deciding a chat action) says happened:
 * "Approved · 3 tasks created", "Approved · deleted", "Rejected · nothing was changed",
 * "Failed" + the error. Pending / running actions get their state label.
 */
export function approvalOutcome(a: ApprovalActionLike & { result?: unknown }, now: Date = new Date()): { label: string; detail: string | null } {
  const state = approvalState(a, now);
  const head = APPROVAL_STATE_META[state].label;
  if (state === "rejected") return { label: `${head} · nothing was changed`, detail: null };
  if (state === "failed") return { label: head, detail: resultError(a.result) ?? "It didn't go through." };
  if (state === "approved" || state === "auto_approved") {
    const tasks = tasksInResult(a.result);
    const created = a.result && typeof a.result === "object" && typeof (a.result as { created?: unknown }).created === "number" ? (a.result as { created: number }).created : null;
    const verb = DONE_VERB.find(([re]) => re.test(a.toolName))?.[1] ?? "done";
    const n = created ?? (tasks.length || null);
    if (n !== null && n !== 1 && /task/.test(a.toolName)) return { label: `${head} · ${n} tasks ${verb}`, detail: null };
    if (n === 1 && /task/.test(a.toolName)) return { label: `${head} · 1 task ${verb}`, detail: null };
    return { label: `${head} · ${verb}`, detail: null };
  }
  return { label: head, detail: null };
}
