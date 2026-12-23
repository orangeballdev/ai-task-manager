"use client";
// The approval decisions log (audit): every request an approval rule raised — what would happen,
// why, and who decided what, where and when. Filtered to an agent or a task by the
// caller; GET /api/approval-requests. Pending requests are decided in the Inbox or on the task.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { History } from "lucide-react";
import { StatusWord } from "@/components/shell/StatusWord";
import type { StatusTone } from "@/lib/shell";
import type { PublicApprovalRequest } from "@/lib/approval-rules-store";

const STATUS: Record<string, { label: string; tone: StatusTone }> = {
  pending: { label: "Waiting", tone: "needs" },
  approved: { label: "Approved", tone: "running" },
  rejected: { label: "Rejected", tone: "blocked" },
  cancelled: { label: "Cancelled", tone: "muted" },
};

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : "";
}

export function ApprovalDecisionsLog({ agentId, taskId, limit = 50, title = "Decisions log" }: { agentId?: string; taskId?: string; limit?: number; title?: string }) {
  const [rows, setRows] = useState<PublicApprovalRequest[] | null>(null);
  const [status, setStatus] = useState("all");

  const load = useCallback(async () => {
    const q = new URLSearchParams({ limit: String(limit), status });
    if (agentId) q.set("agentId", agentId);
    if (taskId) q.set("taskId", taskId);
    const res = await fetch(`/api/approval-requests?${q}`);
    if (res.ok) setRows((await res.json()) as PublicApprovalRequest[]);
  }, [agentId, taskId, limit, status]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold"><History className="size-4" /> {title}</h3>
        <select aria-label="Filter by decision" className="h-8 touch:h-10 rounded-md border border-input bg-transparent px-2 text-sm" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="all">All</option>
          <option value="pending">Waiting</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
          <option value="cancelled">Cancelled</option>
        </select>
      </div>
      {rows === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing yet — every request a rule raises, and your decision, is recorded here.</p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Asked</th>
                <th className="px-3 py-2 font-medium">What</th>
                <th className="px-3 py-2 font-medium">Decision</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((r) => {
                const s = STATUS[r.status] ?? STATUS.pending;
                return (
                  <tr key={r.id} className="align-top">
                    <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">{when(r.requestedAt)}</td>
                    <td className="px-3 py-2">
                      <div className="font-medium">{r.title}</div>
                      <div className="text-xs text-muted-foreground">
                        {r.actionLabel} · <Link href={`/tasks/${r.taskId}#approvals`} className="underline">{r.taskTitle || r.taskId}</Link>
                      </div>
                      <div className="text-xs text-muted-foreground">Why: {r.reason}</div>
                    </td>
                    <td className="px-3 py-2 text-xs">
                      <StatusWord label={s.label} tone={s.tone} />
                      {r.decidedAt && <div className="text-muted-foreground">{when(r.decidedAt)}{r.decidedVia ? ` · ${r.decidedVia}` : ""}</div>}
                      {r.decisionNote && <div className="mt-0.5 italic">“{r.decisionNote}”</div>}
                      {r.consumedAt && <div className="text-muted-foreground">Used {when(r.consumedAt)}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
