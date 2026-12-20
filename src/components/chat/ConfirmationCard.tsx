"use client";
// The Approve / Reject card for a bulk or destructive action the assistant prepared
// (needsConfirmation() in src/lib/assistant.ts), and its outcome once decided.
import { AlertTriangle, Check, CircleSlash, Loader2, ShieldQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { tasksInResult } from "@/lib/assistant";
import type { ChatAction } from "@/lib/assistant-chat";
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

export function ConfirmationCard({ action, onDecide, deciding, disabled }: Props) {
  const summary = action.summary;
  const destructive = summary?.destructive ?? false;
  const lines = summary?.lines ?? [];
  const pending = action.status === "pending";
  const createdTasks = tasksInResult(action.result);
  const error = resultError(action.result);
  const failures = failedItems(action.result);

  return (
    <div
      data-testid="confirmation-card"
      data-status={action.status}
      className={`my-3 rounded-xl border bg-card/60 overflow-hidden ${
        pending ? (destructive ? "border-red-500/40" : "border-[#d97757]/40") : "border-border"
      }`}
    >
      <div className="flex items-start gap-3 px-4 pt-3.5 pb-2">
        <span className={`mt-0.5 shrink-0 ${destructive ? "text-red-400" : "text-[#d97757]"}`}>
          {destructive ? <AlertTriangle className="size-4" /> : <ShieldQuestion className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{summary?.title ?? action.toolName}</p>
          <p className="text-xs text-muted-foreground mt-0.5">
            {pending
              ? destructive
                ? "This can't be undone. Nothing happens until you approve."
                : "Nothing happens until you approve."
              : action.status === "running"
                ? "Running…"
                : action.status === "rejected"
                  ? "You rejected this — nothing was changed."
                  : action.status === "failed"
                    ? "This didn't go through."
                    : "Done."}
          </p>
        </div>
        {!pending && (
          <span
            className={`shrink-0 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
              action.status === "executed"
                ? "bg-emerald-500/15 text-emerald-400"
                : action.status === "rejected"
                  ? "bg-muted text-muted-foreground"
                  : action.status === "running"
                    ? "bg-sky-500/15 text-sky-400"
                    : "bg-red-500/15 text-red-400"
            }`}
          >
            {action.status === "executed" && <Check className="size-3" />}
            {action.status === "rejected" && <CircleSlash className="size-3" />}
            {action.status === "running" && <Loader2 className="size-3 animate-spin" />}
            {action.status === "executed" ? (action.autoApproved ? "Auto-approved" : "Approved") : action.status === "rejected" ? "Rejected" : action.status === "running" ? "Running" : "Failed"}
          </span>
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
