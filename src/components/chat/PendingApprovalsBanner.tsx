"use client";
// The persistent bar just above the chat's reply box while any action in the conversation
// still waits for Approve / Reject: "5 actions waiting for approval", with Review (scrolls to
// the first pending card and highlights it) and — when several wait — Approve all / Reject all,
// each confirmed first with a list of what will happen. With one action it names it and offers
// its Approve / Reject directly. What it shows is pendingBanner() in
// src/lib/assistant-approvals.ts; null renders nothing. Below it, the subtle hint after a
// message was sent past the pending actions (pendingSendHint()).
import { useState } from "react";
import { AlertTriangle, ArrowUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PendingBannerView } from "@/lib/assistant-approvals";
import { BulkConfirm } from "./ConfirmationCard";

const DANGER = "bg-status-bad text-white hover:bg-status-bad/90 dark:bg-status-bad dark:hover:bg-status-bad/90";

export function PendingApprovalsBar({
  view,
  onDecide,
  onDecideAll,
  onReview,
}: {
  view: PendingBannerView | null;
  onDecide: (actionId: string, decision: "approve" | "reject") => void;
  onDecideAll: (actionIds: string[], decision: "approve" | "reject") => void;
  onReview: (actionId: string) => void;
}) {
  const [confirm, setConfirm] = useState<"approve" | "reject" | null>(null);
  if (!view) return null;
  const single = view.items.length === 1 ? view.items[0] : null;
  const anyDestructive = view.items.some((i) => i.destructive);
  return (
    <div
      data-testid="pending-approvals-banner"
      role="region"
      aria-label={view.heading}
      className="mb-2 rounded-xl border-2 border-status-needs/50 bg-status-needs-bg px-3 py-2 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="flex min-w-0 flex-1 basis-56 items-center gap-2 text-sm font-semibold text-status-needs" aria-live="polite">
          <span className="size-2 shrink-0 rounded-full bg-status-needs animate-pulse motion-reduce:animate-none" aria-hidden="true" />
          <span className="min-w-0 truncate" data-testid="pending-approvals-heading">
            {view.heading}
            {single && <span className="font-normal text-foreground">: {single.title}</span>}
          </span>
          {single?.destructive && <AlertTriangle className="size-3.5 shrink-0 text-status-bad" aria-label="Can't be undone" />}
        </p>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => onReview(view.firstId)} data-testid="pending-review">
            <ArrowUp className="size-3.5" aria-hidden="true" />
            Review
          </Button>
          {single ? (
            <>
              <Button type="button" variant="outline" size="sm" className="h-7 px-2.5 text-xs" disabled={view.disabled} onClick={() => onDecide(single.id, "reject")} aria-label={`Reject: ${single.title}`}>
                Reject
              </Button>
              <Button
                type="button"
                size="sm"
                variant={single.destructive ? "destructive" : "default"}
                className={`h-7 px-2.5 text-xs ${single.destructive ? DANGER : ""}`}
                disabled={view.disabled}
                onClick={() => onDecide(single.id, "approve")}
                aria-label={`Approve: ${single.title}`}
              >
                {single.approveLabel}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" size="sm" className="h-7 px-2.5 text-xs" disabled={view.disabled} onClick={() => setConfirm("reject")} data-testid="pending-reject-all">
                Reject all
              </Button>
              <Button
                type="button"
                size="sm"
                variant={anyDestructive ? "destructive" : "default"}
                className={`h-7 px-2.5 text-xs ${anyDestructive ? DANGER : ""}`}
                disabled={view.disabled}
                onClick={() => setConfirm("approve")}
                data-testid="pending-approve-all"
              >
                Approve all ({view.count})
              </Button>
            </>
          )}
        </div>
      </div>
      {confirm && view.bulk && (
        <div className="mt-2">
          <BulkConfirm
            items={view.items}
            decision={confirm}
            onCancel={() => setConfirm(null)}
            onConfirm={() => {
              setConfirm(null);
              onDecideAll(view.items.map((i) => i.id), confirm);
            }}
          />
        </div>
      )}
    </div>
  );
}

/** "Your message didn't approve them" — shown above the input after sending past pending actions. */
export function PendingSendHint({ hint }: { hint: string | null }) {
  if (!hint) return null;
  return (
    <p data-testid="pending-send-hint" className="mb-1.5 px-1 text-xs text-muted-foreground" aria-live="polite">
      <span className="mr-1.5 inline-block size-1.5 rounded-full bg-status-needs align-middle" aria-hidden="true" />
      {hint}
    </p>
  );
}
