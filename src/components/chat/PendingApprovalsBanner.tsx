"use client";
// The sticky bar above the chat input while any action in the conversation still waits for
// Approve / Reject: "2 actions waiting for your approval", each with its title, inline
// Approve / Reject and "Jump to" (scrolls to the card and highlights it). What it shows is
// pendingBanner() in src/lib/assistant-approvals.ts; null renders nothing. Below it, the
// subtle hint after a message was sent past the pending actions (pendingSendHint()).
import { AlertTriangle, ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PendingBannerView } from "@/lib/assistant-approvals";

/** More rows than this scroll inside the bar, so it never pushes the composer off screen. */
const MAX_ROWS_VISIBLE = 3;

export function PendingApprovalsBanner({
  view,
  onDecide,
  onJump,
}: {
  view: PendingBannerView | null;
  onDecide: (actionId: string, decision: "approve" | "reject") => void;
  onJump: (actionId: string) => void;
}) {
  if (!view) return null;
  return (
    <div
      data-testid="pending-approvals-banner"
      role="region"
      aria-label={view.heading}
      className="mb-2 rounded-xl border border-status-needs/40 bg-status-needs-bg/60 px-3 py-2 shadow-sm"
    >
      <p className="flex items-center gap-2 text-xs font-medium text-status-needs" aria-live="polite">
        <span className="size-2 shrink-0 rounded-full bg-status-needs animate-pulse motion-reduce:animate-none" aria-hidden="true" />
        {view.heading}
      </p>
      <ul className={`mt-1.5 flex flex-col divide-y divide-status-needs/15 ${view.items.length > MAX_ROWS_VISIBLE ? "max-h-[7.5rem] overflow-y-auto" : ""}`}>
        {view.items.map((item) => (
          <li key={item.id} data-testid="pending-approval-row" className="flex min-w-0 items-center gap-2 py-1">
            {item.destructive && <AlertTriangle className="size-3.5 shrink-0 text-red-500" aria-label="Can't be undone" />}
            <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={item.title}>
              {item.title}
            </span>
            <button
              type="button"
              onClick={() => onJump(item.id)}
              className="hidden sm:inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              Jump to
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </button>
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={view.disabled} onClick={() => onDecide(item.id, "reject")}>
              Reject
            </Button>
            <Button
              type="button"
              size="sm"
              variant={item.destructive ? "destructive" : "default"}
              disabled={view.disabled}
              onClick={() => onDecide(item.id, "approve")}
              className={`h-7 px-2.5 text-xs ${item.destructive ? "" : "bg-[#c96442] text-white hover:bg-[#b85a3b]"}`}
            >
              {item.approveLabel}
            </Button>
            <button type="button" onClick={() => onJump(item.id)} className="sm:hidden shrink-0 rounded p-1 text-muted-foreground" aria-label={`Jump to ${item.title}`}>
              <ArrowUpRight className="size-3.5" />
            </button>
          </li>
        ))}
      </ul>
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
