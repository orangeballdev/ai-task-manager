"use client";
// The task page's "Approvals" tab: what this task's approval rules stopped (what would happen,
// why), with Approve / Always allow this tool / Reject for the ones waiting, and its history. Decisions go through
// POST /api/approval-requests/[id]/decide → decideApprovalRequest() (the same as the Inbox).
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Check, CheckCheck, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { StatusWord } from "@/components/shell/StatusWord";
import { alwaysAllowTarget } from "@/lib/approval-rules";
import type { PublicApprovalRequest } from "@/lib/approval-rules-store";
import { confirmAlwaysAllow } from "./confirm-always-allow";

function PendingRequest({ request, onDone }: { request: PublicApprovalRequest; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);

  const tool = alwaysAllowTarget(request);

  async function decide(decision: "approve" | "reject", alwaysAllow = false) {
    if (decision === "reject" && !note.trim()) {
      toast.error("Say why you're rejecting it — the agent gets your reason.");
      return;
    }
    setBusy(decision);
    try {
      const res = await fetch(`/api/approval-requests/${request.id}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, note: note.trim() || undefined, alwaysAllow: alwaysAllow || undefined }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string; outcome?: string } | null;
      if (!res.ok) {
        toast.error(body?.error || "Couldn't record the decision");
        return;
      }
      toast.success(
        body?.outcome === "cancelled" ? "Rejected — the task is cancelled."
          : body?.outcome === "waiting" ? "Recorded — the task still waits on another approval."
          : decision === "approve" ? "Approved — the task carries on." : "Rejected — the task goes back to the agent.",
      );
      onDone();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-md border border-border bg-status-needs-bg p-3">
      <div className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-status-needs" />
        <div className="min-w-0">
          <div className="font-medium">{request.title}</div>
          <div className="text-xs text-muted-foreground">{request.actionLabel} · Why: {request.reason}</div>
        </div>
      </div>
      {request.details && <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-background p-2 text-xs">{request.details}</pre>}
      <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="A note for the agent — required to reject" className="min-h-16" />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!!busy} onClick={() => void decide("approve")}><Check className="size-3.5" /> Approve</Button>
        {tool && (
          <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void confirmAlwaysAllow(tool).then((ok) => { if (ok) void decide("approve", true); })}>
            <CheckCheck className="size-3.5" /> Always allow this tool
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void decide("reject")}><X className="size-3.5" /> Reject</Button>
      </div>
    </div>
  );
}

const STATUS_WORD: Record<string, { label: string; tone: "running" | "blocked" | "muted" | "needs" }> = {
  approved: { label: "Approved", tone: "running" },
  rejected: { label: "Rejected", tone: "blocked" },
  cancelled: { label: "Cancelled", tone: "muted" },
  pending: { label: "Waiting for the run to end", tone: "needs" },
};

export function TaskApprovalsPanel({ requests, taskAwaiting }: { requests: PublicApprovalRequest[]; taskAwaiting: boolean }) {
  const router = useRouter();
  const pending = taskAwaiting ? requests.filter((r) => r.status === "pending") : [];
  const history = requests.filter((r) => !pending.includes(r));
  return (
    <div className="flex flex-col gap-4">
      {pending.map((r) => <PendingRequest key={r.id} request={r} onDone={() => router.refresh()} />)}
      {history.length > 0 && (
        <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
          {history.map((r) => {
            const s = STATUS_WORD[r.status] ?? STATUS_WORD.pending;
            return (
              <li key={r.id} className="flex flex-col gap-0.5 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{r.title}</span>
                  <span className="text-xs"><StatusWord label={s.label} tone={s.tone} /></span>
                </div>
                <div className="text-xs text-muted-foreground">
                  {r.actionLabel} · asked {new Date(r.requestedAt).toLocaleString()}
                  {r.decidedAt ? ` · decided ${new Date(r.decidedAt).toLocaleString()}${r.decidedVia ? ` (${r.decidedVia})` : ""}` : ""}
                </div>
                <div className="text-xs text-muted-foreground">Why: {r.reason}</div>
                {r.decisionNote && <div className="text-xs italic">“{r.decisionNote}”</div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
