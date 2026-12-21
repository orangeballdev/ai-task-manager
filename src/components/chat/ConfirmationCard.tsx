"use client";
// The Approve / Reject card for a bulk or destructive action the assistant prepared
// (needsConfirmation() in src/lib/assistant.ts), and its outcome once decided. The state
// badge (Waiting for your approval / Running / Approved / Rejected / Failed / Expired) and the
// time come from approvalState() in src/lib/assistant-approvals.ts, i.e. from the stored
// action record. Resolved cards collapse to one line (expandable) so they stop competing for
// attention; the sticky PendingApprovalsBanner's "Jump to" scrolls here and highlights it.
import { useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, CircleSlash, Clock, Loader2, ShieldQuestion, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { tasksInResult } from "@/lib/assistant";
import type { ChatAction } from "@/lib/assistant-chat";
import { APPROVAL_STATE_META, approvalCardDomId, approvalState, approvalTimeLabel, type ApprovalState, type ApprovalTone } from "@/lib/assistant-approvals";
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
  /** Briefly highlighted after the pending-approvals banner's "Jump to". */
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

function resultError(result: unknown): string | null {
  if (result && typeof result === "object" && typeof (result as { error?: unknown }).error === "string") {
    return (result as { error: string }).error;
  }
  return null;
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

export function ConfirmationCard({ action, onDecide, deciding, disabled, highlighted, now }: Props) {
  const summary = action.summary;
  const destructive = summary?.destructive ?? false;
  const lines = summary?.lines ?? [];
  const state = approvalState(action, now);
  const pending = state === "pending";
  const resolved = APPROVAL_STATE_META[state].resolved;
  const [expanded, setExpanded] = useState(false);
  const createdTasks = tasksInResult(action.result);
  const error = resultError(action.result);
  const failures = failedItems(action.result);
  const title = summary?.title ?? action.toolName;
  const time = approvalTimeLabel(action, now);
  const ring = highlighted ? " ring-2 ring-status-needs ring-offset-2 ring-offset-background" : "";

  // Resolved: one compact line (expand for the item list); task links and errors stay visible.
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
          className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-muted/40 rounded-lg"
        >
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            <span className="text-foreground/80">{title}</span>
          </span>
          <span className="hidden sm:inline shrink-0 text-[11px] text-muted-foreground">{time}</span>
          <ApprovalStateBadge state={state} />
        </button>
        {state === "rejected" && <span className="sr-only">You rejected this — nothing was changed.</span>}
        {(createdTasks.length > 0 || error || failures.length > 0) && (
          <div className="px-3 pb-2 flex flex-col gap-2">
            {createdTasks.length > 0 && <TaskLinks tasks={createdTasks} />}
            {(error || failures.length > 0) && (
              <div className="rounded-md border border-status-bad/30 bg-status-bad-bg px-2.5 py-1.5 text-xs text-status-bad whitespace-pre-wrap">
                {[error, ...failures].filter(Boolean).join("\n")}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      id={approvalCardDomId(action.id)}
      data-testid="confirmation-card"
      data-status={action.status}
      data-state={state}
      className={`my-3 scroll-mt-4 rounded-xl border bg-card/60 overflow-hidden transition-shadow ${
        pending ? (destructive ? "border-red-500/40" : "border-[#d97757]/40") : "border-border"
      }${ring}`}
    >
      <div className="flex items-start gap-3 px-4 pt-3.5 pb-2">
        <span className={`mt-0.5 shrink-0 ${destructive ? "text-red-400" : "text-[#d97757]"}`}>
          {destructive ? <AlertTriangle className="size-4" /> : <ShieldQuestion className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground mt-0.5">{stateNote(state, destructive)}</p>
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
            className="-mr-1 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <ChevronDown className="size-4" />
          </button>
        )}
      </div>

      {lines.length > 0 && (
        <ul className="mx-4 mb-3 max-h-56 overflow-y-auto rounded-lg border border-border/60 bg-background/40 divide-y divide-border/50 text-sm">
          {lines.map((line, i) => (
            <li key={i} className="px-3 py-1.5 text-muted-foreground">
              {line}
            </li>
          ))}
        </ul>
      )}
      {lines.length > VISIBLE_LINES && (
        <p className="mx-4 -mt-2 mb-3 text-[11px] text-muted-foreground">{lines.length} items — scroll to see them all.</p>
      )}

      {createdTasks.length > 0 && (
        <div className="mx-4 mb-3">
          <TaskLinks tasks={createdTasks} />
        </div>
      )}
      {(error || failures.length > 0) && (
        <div className="mx-4 mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300 whitespace-pre-wrap">
          {[error, ...failures].filter(Boolean).join("\n")}
        </div>
      )}

      {pending && (
        <div className="flex items-center justify-end gap-2 border-t border-border/60 bg-muted/20 px-4 py-2.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={deciding || disabled}
            onClick={() => onDecide?.(action, "reject")}
          >
            Reject
          </Button>
          <Button
            type="button"
            size="sm"
            variant={destructive ? "destructive" : "default"}
            disabled={deciding || disabled}
            onClick={() => onDecide?.(action, "approve")}
            className={destructive ? "" : "bg-[#c96442] text-white hover:bg-[#b85a3b]"}
          >
            {deciding && <Loader2 className="size-3.5 animate-spin" />}
            {destructive ? "Approve" : summary && summary.count > 1 ? `Approve ${summary.count}` : "Approve"}
          </Button>
        </div>
      )}
    </div>
  );
}
