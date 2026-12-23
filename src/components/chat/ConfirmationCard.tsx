"use client";
// The Approve / Reject cards for actions the assistant prepared (needsConfirmation() in
// src/lib/assistant.ts), and their outcome once decided:
//
//   - ConfirmationCard: one action. While pending it's a distinct bordered card headed "Needs
//     your approval" with the summary and clearly labelled Approve (primary) / Reject buttons;
//     a destructive action (delete, cancel) is red, says "Will delete / change — can't be
//     undone" above the list of what it affects, and its button says so.
//   - ConfirmationGroup: two or more actions one assistant turn prepared, as one card with a
//     checklist — per-item Approve / Reject plus Approve all / Reject all (confirmed first) —
//     instead of a scattered stack of cards.
//
// Both sit after the turn's text (ChatMessages), so they're never buried above a long reply,
// and the sticky PendingApprovalsBar above the reply box points at them. The state comes from
// the stored action record (approvalState() / approvalOutcome() in
// src/lib/assistant-approvals.ts), so it's the same after a reload, and the same whether the
// decision was made here, in another tab, in the Inbox or in Slack. Decided cards show the
// result in place ("Approved · 3 tasks created", "Rejected · nothing was changed", the error)
// and no buttons.
import { useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, CircleSlash, Clock, Loader2, ShieldQuestion, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { tasksInResult } from "@/lib/assistant";
import type { ChatAction } from "@/lib/assistant-chat";
import {
  APPROVAL_STATE_META,
  approvalCardDomId,
  approvalOutcome,
  approvalState,
  approvalTimeLabel,
  bulkDecisionConfirm,
  type ApprovalState,
  type ApprovalTone,
} from "@/lib/assistant-approvals";
import { TaskLinks } from "./TaskLinks";

/** More lines than this get a "scroll to see them all" hint (the list scrolls inside the card). */
const VISIBLE_LINES = 8;

interface Props {
  action: ChatAction;
  onDecide?: (action: ChatAction, decision: "approve" | "reject") => void;
  /** A decision for this action is being sent. */
  deciding?: boolean;
  /** Another turn is streaming — deciding now would be refused. */
  disabled?: boolean;
  /** Briefly highlighted after the pending bar's "Review". */
  highlighted?: boolean;
  /** For tests: the clock the state and time are derived with. */
  now?: Date;
}

const TONE_CLASS: Record<ApprovalTone, string> = {
  needs: "bg-status-needs-bg text-status-needs",
  running: "bg-status-review-bg text-status-review",
  ok: "bg-status-ok-bg text-status-ok",
  muted: "bg-muted text-muted-foreground",
  blocked: "bg-status-bad-bg text-status-bad",
};

const RING = " ring-2 ring-status-needs ring-offset-2 ring-offset-background";

/** A solid red primary button for a destructive approve (the "destructive" variant is only tinted). */
const DANGER = "bg-status-bad text-white hover:bg-status-bad/90 dark:bg-status-bad dark:hover:bg-status-bad/90";

/** The coloured state pill: "● Waiting for your approval", "✓ Approved", … */
export function ApprovalStateBadge({ state }: { state: ApprovalState }) {
  const meta = APPROVAL_STATE_META[state];
  return (
    <span
      data-testid="approval-state"
      data-state={state}
      className={`shrink-0 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${TONE_CLASS[meta.tone]}`}
    >
      {state === "pending" && <span className="size-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none" aria-hidden="true" />}
      {(state === "approved" || state === "auto_approved") && <Check className="size-3" aria-hidden="true" />}
      {state === "rejected" && <CircleSlash className="size-3" aria-hidden="true" />}
      {state === "running" && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
      {state === "failed" && <XCircle className="size-3" aria-hidden="true" />}
      {state === "expired" && <Clock className="size-3" aria-hidden="true" />}
      {meta.label}
    </span>
  );
}

function failedItems(result: unknown): string[] {
  if (!result || typeof result !== "object" || !Array.isArray((result as { results?: unknown }).results)) return [];
  return ((result as { results: { ok: boolean; error?: string; index: number }[] }).results)
    .filter((r) => !r.ok)
    .map((r) => `Task ${r.index + 1}: ${r.error ?? "failed"}`);
}

function stateNote(state: ApprovalState, destructive: boolean): string {
  switch (state) {
    case "pending":
      return destructive ? "This can't be undone. Nothing happens until you approve." : "Nothing happens until you approve.";
    case "running":
      return "Running…";
    case "rejected":
      return "You rejected this — nothing was changed.";
    case "failed":
      return "This didn't go through.";
    case "expired":
      return "This waited too long and can no longer be approved — nothing was changed. Ask the assistant to prepare it again.";
    default:
      return "Done.";
  }
}

/** The approve button's text: "Delete" / "Approve 3" / "Approve". */
function approveLabel(action: ChatAction): string {
  const s = action.summary;
  if (s?.destructive) return /^(delete|remove)_/.test(action.toolName) ? "Approve delete" : "Approve";
  return s && s.count > 1 ? `Approve ${s.count}` : "Approve";
}

/** The summary's item list: what it creates, or — destructive — what it will delete or change. */
function ItemLines({ lines, destructive, className = "" }: { lines: string[]; destructive: boolean; className?: string }) {
  if (!lines.length) return null;
  return (
    <div className={className}>
      {destructive && (
        <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-status-bad" data-testid="approval-destructive-label">
          Will delete / change — can&apos;t be undone
        </p>
      )}
      <ul
        className={`max-h-56 overflow-y-auto rounded-lg border divide-y text-sm ${destructive ? "border-status-bad/30 divide-status-bad/15 bg-status-bad-bg/40" : "border-border/60 divide-border/50 bg-background/40"}`}
      >
        {lines.map((line, i) => (
          <li key={i} className="px-3 py-1.5 text-foreground/80 break-words whitespace-pre-wrap">
            {line}
          </li>
        ))}
      </ul>
      {lines.length > VISIBLE_LINES && <p className="mt-1 text-[11px] text-muted-foreground">{lines.length} items — scroll to see them all.</p>}
    </div>
  );
}

/** After a decision: "Approved · 3 tasks created", links to the tasks, and any errors. */
function Outcome({ action, now, compact = false }: { action: ChatAction; now?: Date; compact?: boolean }) {
  const state = approvalState(action, now);
  const outcome = approvalOutcome(action, now);
  const createdTasks = tasksInResult(action.result);
  const failures = failedItems(action.result);
  const errors = [state === "failed" ? outcome.detail : null, ...failures].filter(Boolean) as string[];
  return (
    <>
      {createdTasks.length > 0 && (
        <div className={compact ? "" : "mx-4 mb-3"}>
          <TaskLinks tasks={createdTasks} />
        </div>
      )}
      {errors.length > 0 && (
        <div className={`${compact ? "" : "mx-4 mb-3 "}rounded-md border border-status-bad/30 bg-status-bad-bg px-2.5 py-1.5 text-xs text-status-bad whitespace-pre-wrap`} role="alert">
          {errors.join("\n")}
        </div>
      )}
    </>
  );
}

export function ConfirmationCard({ action, onDecide, deciding, disabled, highlighted, now }: Props) {
  const summary = action.summary;
  const destructive = summary?.destructive ?? false;
  const lines = summary?.lines ?? [];
  const state = approvalState(action, now);
  const pending = state === "pending";
  const resolved = APPROVAL_STATE_META[state].resolved;
  const [expanded, setExpanded] = useState(false);
  const title = summary?.title ?? action.toolName;
  const time = approvalTimeLabel(action, now);
  const outcome = approvalOutcome(action, now);
  const ring = highlighted ? RING : "";
  const headingId = `${approvalCardDomId(action.id)}-title`;

  // Resolved: one compact line with the result (expand for the item list); task links and errors stay visible.
  if (resolved && !expanded) {
    return (
      <div
        id={approvalCardDomId(action.id)}
        data-testid="confirmation-card"
        data-status={action.status}
        data-state={state}
        data-compact="true"
        className={`my-2 scroll-mt-4 rounded-lg border border-border bg-card/40 transition-shadow${ring}`}
      >
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-expanded={false}
          title={stateNote(state, destructive)}
          className="flex touch:min-h-11 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-muted/40 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            <span className="text-foreground/80">{title}</span>
            <span data-testid="approval-outcome"> — {outcome.label}</span>
          </span>
          <span className="hidden sm:inline shrink-0 text-[11px] text-muted-foreground">{time}</span>
          <ApprovalStateBadge state={state} />
        </button>
        {state === "rejected" && <span className="sr-only">You rejected this — nothing was changed.</span>}
        <div className="px-3 pb-2 flex flex-col gap-2 empty:hidden">
          <Outcome action={action} now={now} compact />
        </div>
      </div>
    );
  }

  return (
    <section
      id={approvalCardDomId(action.id)}
      data-testid="confirmation-card"
      data-status={action.status}
      data-state={state}
      aria-labelledby={headingId}
      className={`my-3 scroll-mt-24 rounded-xl border-2 overflow-hidden transition-shadow shadow-sm ${
        pending ? (destructive ? "border-status-bad/60 bg-status-bad-bg/30" : "border-status-needs/60 bg-status-needs-bg/30") : "border-border bg-card/60"
      }${ring}`}
    >
      {pending && (
        <div
          className={`flex items-center gap-2 px-4 py-1.5 text-xs font-semibold uppercase tracking-wide ${destructive ? "bg-status-bad-bg text-status-bad" : "bg-status-needs-bg text-status-needs"}`}
          data-testid="approval-heading"
        >
          {destructive ? <AlertTriangle className="size-3.5" aria-hidden="true" /> : <ShieldQuestion className="size-3.5" aria-hidden="true" />}
          Needs your approval
        </div>
      )}
      <div className="flex items-start gap-3 px-4 pt-3 pb-2">
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="text-sm font-semibold text-foreground">{title}</h3>
          <p className="text-xs text-muted-foreground mt-0.5">{resolved ? outcome.label : stateNote(state, destructive)}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <ApprovalStateBadge state={state} />
          <span className="text-[11px] text-muted-foreground" data-testid="approval-time">{time}</span>
        </div>
        {resolved && (
          <button
            type="button"
            onClick={() => setExpanded(false)}
            aria-label="Collapse"
            aria-expanded
            className="-mr-1 touch:-mr-3 touch:-mt-3 touch:p-3.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <ChevronDown className="size-4" />
          </button>
        )}
      </div>

      <ItemLines lines={lines} destructive={destructive && pending} className="mx-4 mb-3" />
      <Outcome action={action} now={now} />

      {pending && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 bg-background/60 px-4 py-2.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={deciding || disabled}
            onClick={() => onDecide?.(action, "reject")}
            aria-label={`Reject: ${title}`}
          >
            Reject
          </Button>
          <Button
            type="button"
            size="sm"
            variant={destructive ? "destructive" : "default"}
            className={destructive ? DANGER : ""}
            disabled={deciding || disabled}
            onClick={() => onDecide?.(action, "approve")}
            aria-label={`Approve: ${title}`}
            data-testid="approve-button"
          >
            {deciding && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
            {approveLabel(action)}
          </Button>
        </div>
      )}
    </section>
  );
}

/** "Approve all" / "Reject all" asked first: what will happen, then Confirm / Cancel. Also used by the pending bar. */
export function BulkConfirm({
  items,
  decision,
  onConfirm,
  onCancel,
}: {
  items: { title: string; destructive: boolean }[];
  decision: "approve" | "reject";
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const c = bulkDecisionConfirm(items, decision);
  return (
    <div role="alertdialog" aria-label={c.heading} data-testid="bulk-confirm" className="rounded-lg border border-border bg-background px-3 py-2.5 text-sm">
      <p className="font-medium text-foreground">{c.heading}</p>
      <ul className="mt-1.5 max-h-40 overflow-y-auto text-xs text-muted-foreground">
        {c.lines.map((l, i) => (
          <li key={i} className="py-0.5">{l}</li>
        ))}
      </ul>
      <div className="mt-2 flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} autoFocus>
          Cancel
        </Button>
        <Button type="button" size="sm" variant={c.destructive ? "destructive" : "default"} className={c.destructive ? DANGER : ""} onClick={onConfirm} data-testid="bulk-confirm-go">
          {c.confirmLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * Two or more actions from one assistant turn, as one card: a checklist with each action's
 * summary, state and its own Approve / Reject, plus Approve all / Reject all for the ones still
 * waiting. Each row keeps the action's card id, so the pending bar's Review lands on it.
 */
export function ConfirmationGroup({
  actions,
  onDecide,
  onDecideAll,
  decidingIds = [],
  disabled,
  highlightedId,
  now,
}: {
  actions: ChatAction[];
  onDecide?: (action: ChatAction, decision: "approve" | "reject") => void;
  onDecideAll?: (actions: ChatAction[], decision: "approve" | "reject") => void;
  decidingIds?: readonly string[];
  disabled?: boolean;
  highlightedId?: string | null;
  now?: Date;
}) {
  const [confirm, setConfirm] = useState<"approve" | "reject" | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const pending = actions.filter((a) => approvalState(a, now) === "pending" && !decidingIds.includes(a.id));
  const anyPending = pending.length > 0;
  const anyDestructive = pending.some((a) => a.summary?.destructive);
  const busy = disabled || decidingIds.length > 0;
  const headingId = `approval-group-${actions[0]?.id}-title`;
  return (
    <section
      data-testid="confirmation-group"
      aria-labelledby={headingId}
      className={`my-3 scroll-mt-24 rounded-xl border-2 overflow-hidden shadow-sm ${
        anyPending ? (anyDestructive ? "border-status-bad/60 bg-status-bad-bg/20" : "border-status-needs/60 bg-status-needs-bg/20") : "border-border bg-card/60"
      }`}
    >
      <div
        className={`flex items-center gap-2 px-4 py-1.5 text-xs font-semibold uppercase tracking-wide ${anyPending ? (anyDestructive ? "bg-status-bad-bg text-status-bad" : "bg-status-needs-bg text-status-needs") : "bg-muted text-muted-foreground"}`}
      >
        {anyDestructive ? <AlertTriangle className="size-3.5" aria-hidden="true" /> : <ShieldQuestion className="size-3.5" aria-hidden="true" />}
        <span id={headingId}>
          {anyPending ? `Needs your approval · ${pending.length} of ${actions.length} action${actions.length === 1 ? "" : "s"}` : `${actions.length} actions · all decided`}
        </span>
      </div>
      <ul className="divide-y divide-border/60" aria-label="Actions">
        {actions.map((a) => {
          const state = approvalState(a, now);
          const isPending = state === "pending";
          const destructive = a.summary?.destructive ?? false;
          const deciding = decidingIds.includes(a.id);
          const title = a.summary?.title ?? a.toolName;
          const lines = a.summary?.lines ?? [];
          const expanded = open[a.id] ?? false;
          return (
            <li
              key={a.id}
              id={approvalCardDomId(a.id)}
              data-testid="confirmation-group-item"
              data-state={state}
              className={`scroll-mt-24 px-4 py-2.5 transition-shadow${highlightedId === a.id ? RING : ""}`}
            >
              <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
                <span className="mt-0.5 touch:mt-3 shrink-0" aria-hidden="true">
                  {isPending ? (
                    destructive ? <AlertTriangle className="size-4 text-status-bad" /> : <span className="block size-4 rounded border-2 border-status-needs" />
                  ) : state === "approved" || state === "auto_approved" ? (
                    <Check className="size-4 text-status-ok" />
                  ) : state === "running" ? (
                    <Loader2 className="size-4 animate-spin text-status-review" />
                  ) : state === "failed" ? (
                    <XCircle className="size-4 text-status-bad" />
                  ) : (
                    <CircleSlash className="size-4 text-muted-foreground" />
                  )}
                </span>
                <div className="min-w-0 flex-1 basis-48">
                  <button
                    type="button"
                    onClick={() => setOpen((o) => ({ ...o, [a.id]: !expanded }))}
                    aria-expanded={expanded}
                    disabled={!lines.length}
                    className="flex touch:min-h-10 max-w-full items-center gap-1 rounded text-left text-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
                  >
                    {lines.length > 0 && <ChevronRight className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? "rotate-90" : ""}`} aria-hidden="true" />}
                    <span className="min-w-0 break-words">{title}</span>
                  </button>
                  <p className="text-xs text-muted-foreground" data-testid="approval-outcome">
                    {isPending ? (destructive ? "Can't be undone" : lines[0] ?? "Waiting for your approval") : approvalOutcome(a, now).label}
                  </p>
                </div>
                {isPending ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button type="button" variant="outline" size="sm" className="h-7 px-2.5 text-xs" disabled={busy || deciding} onClick={() => onDecide?.(a, "reject")} aria-label={`Reject: ${title}`}>
                      Reject
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={destructive ? "destructive" : "default"}
                      className={`h-7 px-2.5 text-xs ${destructive ? DANGER : ""}`}
                      disabled={busy || deciding}
                      onClick={() => onDecide?.(a, "approve")}
                      aria-label={`Approve: ${title}`}
                    >
                      {deciding && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
                      {approveLabel(a)}
                    </Button>
                  </div>
                ) : (
                  <ApprovalStateBadge state={state} />
                )}
              </div>
              {expanded && <ItemLines lines={lines} destructive={destructive && isPending} className="mt-2 ml-7" />}
              {!isPending && (
                <div className="mt-1.5 ml-7 flex flex-col gap-1.5 empty:hidden">
                  <Outcome action={a} now={now} compact />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {pending.length > 1 && (
        <div className="border-t border-border/60 bg-background/60 px-4 py-2.5">
          {confirm ? (
            <BulkConfirm
              items={pending.map((a) => ({ title: a.summary?.title ?? a.toolName, destructive: a.summary?.destructive ?? false }))}
              decision={confirm}
              onCancel={() => setConfirm(null)}
              onConfirm={() => {
                setConfirm(null);
                onDecideAll?.(pending, confirm);
              }}
            />
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirm("reject")} data-testid="group-reject-all">
                Reject all
              </Button>
              <Button type="button" size="sm" variant={anyDestructive ? "destructive" : "default"} className={anyDestructive ? DANGER : ""} disabled={busy} onClick={() => setConfirm("approve")} data-testid="group-approve-all">
                Approve all ({pending.length})
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
