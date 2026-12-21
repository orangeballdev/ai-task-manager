// Pending approvals in the assistant chat — pure, so it's unit-tested without a browser
// (src/lib/__tests__/assistant-approvals.test.ts). Everything here is derived from the stored
// action records (AssistantAction rows → publicAction() → ChatAction), never from what the
// page happened to see stream by, so the state survives a reload and reopening a conversation:
//
//   - approvalState(): the state badge an Approve / Reject card shows (Waiting for your
//     approval / Running / Approved / Auto-approved / Rejected / Failed / Expired);
//   - pendingApprovals() / pendingBanner(): which actions still wait, and the sticky
//     "2 actions waiting for your approval" bar above the chat input;
//   - pendingSendHint(): the hint above the input after the user sends a message past them;
//   - chatApprovalsBadge() / needsYouTotal(): the indicator outside the chat (the Assistant
//     nav entry and the Inbox "needs you" count).
//
// A pending action expires ACTION_EXPIRY_MS after it was proposed: the card then says
// "Expired" instead of waiting forever, and the server refuses to run it (claimAction()).
import { timeAgo } from "./shell";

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

/** "1 action waiting for your approval" / "3 actions waiting for your approval". */
export function pendingHeading(count: number): string {
  return `${count} action${count === 1 ? "" : "s"} waiting for your approval`;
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
  opts: { now?: Date; decidingId?: string | null; busy?: boolean; loading?: boolean } = {},
): PendingBannerView | null {
  if (opts.loading) return null;
  const pending = pendingApprovals(actions, opts.now).filter((a) => a.id !== opts.decidingId);
  if (!pending.length) return null;
  return {
    count: pending.length,
    heading: pendingHeading(pending.length),
    items: pending.map((a) => ({
      id: a.id,
      title: a.summary?.title || a.toolName,
      destructive: a.summary?.destructive ?? false,
      approveLabel: !a.summary?.destructive && (a.summary?.count ?? 1) > 1 ? `Approve ${a.summary!.count}` : "Approve",
    })),
    disabled: !!opts.busy || !!opts.decidingId,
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

/** The global "needs you" count: open Inbox items plus pending chat approvals. */
export function needsYouTotal(inboxCount: number, chatApprovals: number): number {
  return Math.max(0, inboxCount) + Math.max(0, chatApprovals);
}
