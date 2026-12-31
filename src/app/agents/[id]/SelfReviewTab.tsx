"use client";
// The agent page's Self-review tab: the weekly review switch and "Review now", suggestions waiting
// for the user (before/after diff, Approve / Edit & approve / Reject with a reason), the review
// history, decided suggestions, and every version of the instructions with Restore.
// Reads GET /api/agents/{id}/reviews (getSelfReview); decisions go through
// POST /api/agents/{id}/suggestions/{sid} and POST /api/agents/{id}/instructions/restore.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { AlertTriangle, Check, History, Pencil, RotateCcw, Sparkles, X } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import {
  AUTO_APPLIED,
  INSTRUCTION_SOURCE_LABELS,
  lineDiff,
  type DiffLine,
  type PublicAgentSuggestion,
  type PublicInstructionVersion,
} from "@/lib/agent-self-review";
import type { SelfReviewOverview } from "@/lib/agent-self-review-store";
import { formatUsd, formatWhen } from "../agent-ui";

function Diff({ lines }: { lines: DiffLine[] }) {
  return (
    <div className="overflow-x-auto rounded-md border border-border bg-soft py-2 font-mono text-xs" aria-label="Proposed change">
      {lines.map((l, i) => (
        <div key={i} className={`whitespace-pre-wrap px-3 ${l.op === "+" ? "bg-status-ok-bg text-status-ok" : l.op === "-" ? "bg-status-bad-bg text-status-bad line-through decoration-1" : "text-muted-foreground"}`}>
          <span aria-hidden="true">{l.op === " " ? "  " : `${l.op} `}</span>
          <span className="sr-only">{l.op === "+" ? "Added: " : l.op === "-" ? "Removed: " : ""}</span>
          {l.text || " "}
        </div>
      ))}
    </div>
  );
}

function Evidence({ s, agentId }: { s: PublicAgentSuggestion; agentId: string }) {
  if (s.evidence.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-muted-foreground">Evidence:</span>
      {s.evidence.map((e) => {
        const label = `${e.type === "task" ? "Task" : e.type === "proposal" ? "Proposal" : "Note"}: ${e.title.length > 60 ? `${e.title.slice(0, 59)}…` : e.title}`;
        const key = `${e.type}:${e.id}`;
        // A proposal has no page of its own to link to.
        if (e.type === "proposal") return <span key={key} className="rounded-md bg-tag px-2 py-0.5">{label}</span>;
        return (
          <Link key={key} href={e.type === "task" ? `/tasks/${e.id}` : `/agents/${agentId}#memory`} className="rounded-md bg-tag px-2 py-0.5 hover:underline">
            {label}
          </Link>
        );
      })}
    </div>
  );
}

function NoteChanges({ s }: { s: PublicAgentSuggestion }) {
  if (!s.noteOps) return null;
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {s.noteOps.edit.map((e) => (
        <li key={`e-${e.id}`}>
          <span className="text-muted-foreground">Reword </span>
          <span className="line-through decoration-1 text-status-bad">{s.noteSnapshot?.[e.id] ?? e.id}</span>
          <span className="text-muted-foreground"> → </span>
          <span className="text-status-ok">{e.text}</span>
        </li>
      ))}
      {s.noteOps.remove.map((id) => (
        <li key={`r-${id}`}><span className="text-muted-foreground">Remove </span><span className="line-through decoration-1 text-status-bad">{s.noteSnapshot?.[id] ?? id}</span></li>
      ))}
    </ul>
  );
}

function PendingSuggestion({ s, agentId, onDecided }: { s: PublicAgentSuggestion; agentId: string; onDecided: () => void }) {
  const [mode, setMode] = useState<"view" | "edit" | "reject">("view");
  const editable = s.kind === "instructions" ? (s.afterText ?? "") : s.noteOps?.edit.length === 1 ? s.noteOps.edit[0].text : null;
  const [text, setText] = useState(editable ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  async function decide(body: Record<string, unknown>, ok: string) {
    setBusy(true);
    try {
      const res = await fetch(`/api/agents/${agentId}/suggestions/${s.id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(out.error ?? "That didn't work");
      else toast.success(ok);
      onDecided();
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className={`flex flex-col gap-3 rounded-lg border p-4 ${s.weakensRestriction ? "border-status-bad" : "border-border"}`}>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="rounded-md bg-tag px-2 py-0.5 text-xs font-medium">{s.kind === "instructions" ? "Instructions" : "Learned notes"}</span>
        <span className="font-medium">{s.title}</span>
        <span className="ml-auto text-xs text-muted-foreground">{formatWhen(s.createdAt)}</span>
      </div>
      {s.weakensRestriction && (
        <p className="flex items-start gap-1.5 rounded-md bg-status-bad-bg px-3 py-2 text-sm text-status-bad">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          This removes or loosens a restriction{s.kind === "instructions" ? " in the instructions" : ""}. Check it carefully before approving.
        </p>
      )}
      <p className="text-sm">{s.explanation}</p>
      {s.kind === "instructions" && mode !== "edit" && <Diff lines={lineDiff(s.beforeText ?? "", s.afterText ?? "")} />}
      {s.kind === "notes" && mode !== "edit" && <NoteChanges s={s} />}
      <Evidence s={s} agentId={agentId} />
      {mode === "edit" && (
        <div className="flex flex-col gap-2">
          <label className="text-sm text-muted-foreground" htmlFor={`edit-${s.id}`}>{s.kind === "instructions" ? "Instructions to save" : "Note text to save"}</label>
          <Textarea id={`edit-${s.id}`} value={text} onChange={(e) => setText(e.target.value)} rows={s.kind === "instructions" ? 12 : 3} />
          {s.kind === "instructions" && <Diff lines={lineDiff(s.beforeText ?? "", text)} />}
        </div>
      )}
      {mode === "reject" && (
        <div className="flex flex-col gap-1.5">
          <label className="text-sm text-muted-foreground" htmlFor={`reason-${s.id}`}>Why not? (optional; the next review sees it)</label>
          <Input id={`reason-${s.id}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} autoFocus
            onKeyDown={(e) => { if (e.key === "Enter") void decide({ decision: "reject", reason }, "Rejected"); }} />
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {mode === "view" && (
          <>
            <Button size="sm" disabled={busy} onClick={() => void decide({ decision: "approve" }, "Applied")}><Check className="mr-1.5 size-4" />Approve</Button>
            {editable !== null && <Button size="sm" variant="outline" disabled={busy} onClick={() => setMode("edit")}><Pencil className="mr-1.5 size-4" />Edit &amp; approve</Button>}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void decide({ decision: "reject" }, "Rejected")}><X className="mr-1.5 size-4" />Reject</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setMode("reject")}>Reject with a reason…</Button>
          </>
        )}
        {mode === "edit" && (
          <>
            <Button size="sm" disabled={busy || !text.trim()} onClick={() => void decide({ decision: "approve", text }, "Applied your edited version")}><Check className="mr-1.5 size-4" />Approve edited version</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setMode("view"); setText(editable ?? ""); }}>Cancel</Button>
          </>
        )}
        {mode === "reject" && (
          <>
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => void decide({ decision: "reject", reason }, "Rejected")}>Reject</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setMode("view")}>Cancel</Button>
          </>
        )}
      </div>
    </li>
  );
}

// Note changes the review applied itself (AUTO_APPLIED in src/lib/agent-self-review.ts).
const statusText = (s: PublicAgentSuggestion) => (s.status === "approved" && s.decidedBy === AUTO_APPLIED ? "Applied automatically" : STATUS_TEXT[s.status] ?? s.status);
const STATUS_TEXT: Record<string, string> = { approved: "Approved", rejected: "Rejected", stale: "Out of date", pending: "Waiting" };
const REVIEW_STATUS_TEXT: Record<string, string> = { completed: "Completed", skipped: "Skipped", failed: "Failed", running: "Running" };

function VersionRow({ v, agentId, onRestored }: { v: PublicInstructionVersion; agentId: string; onRestored: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  async function restore() {
    if (!window.confirm("Restore this version of the instructions? The current text is kept in the history.")) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/agents/${agentId}/instructions/restore`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ versionId: v.id }) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(out.error ?? "That didn't work");
      else toast.success("Instructions restored");
      onRestored();
    } finally {
      setBusy(false);
    }
  }
  const who = v.source === "suggestion" ? "approved from the agent's self-review" : v.actor === "mcp" ? "via MCP" : v.actor === "api" ? "via the API" : v.actor === "ui" ? "on this page" : v.actor ? "by a user" : "";
  return (
    <li className="flex flex-col gap-2 border-b border-border py-2.5 last:border-0">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{INSTRUCTION_SOURCE_LABELS[v.source] ?? v.source}</span>
        {who && <span className="text-muted-foreground">{who}</span>}
        <span className="text-muted-foreground">· {formatWhen(v.createdAt)}</span>
        {v.current && <span className="rounded-full bg-status-ok-bg px-2 py-px text-xs text-status-ok">Current</span>}
        <span className="ml-auto flex gap-1">
          <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)} aria-expanded={open}>{open ? "Hide" : "Show"}</Button>
          {!v.current && <Button size="sm" variant="outline" disabled={busy} onClick={() => void restore()}><RotateCcw className="mr-1.5 size-4" />Restore</Button>}
        </span>
      </div>
      {open && <pre className="whitespace-pre-wrap rounded-md bg-soft p-3 text-xs">{v.text || "(empty)"}</pre>}
    </li>
  );
}

export function SelfReviewTab({ agentId, onChanged }: { agentId: string; onChanged?: () => void }) {
  const [data, setData] = useState<SelfReviewOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchJson<SelfReviewOverview>(`/api/agents/${agentId}/reviews`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the self-review.");
    }
  }, [agentId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
    void load();
    const t = setInterval(() => void load(), 20_000);
    return () => clearInterval(t);
  }, [load]);

  const changed = () => { void load(); onChanged?.(); };

  async function reviewNow() {
    setReviewing(true);
    try {
      const res = await fetch(`/api/agents/${agentId}/reviews`, { method: "POST" });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(out.error ?? "That didn't work");
      else if (out.status === "skipped") toast.message(out.summary ?? "Skipped");
      else if (out.status === "failed") toast.error(out.error ?? "The review failed");
      else toast.success(out.suggestionCount ? `${out.suggestionCount} suggestion${out.suggestionCount === 1 ? "" : "s"}, listed below` : "Reviewed: no changes needed");
      changed();
    } finally {
      setReviewing(false);
    }
  }

  async function toggle(enabled: boolean) {
    const res = await fetch(`/api/agents/${agentId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ selfReviewEnabled: enabled }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) toast.error(out.error ?? "That didn't work");
    else toast.success(enabled ? "Weekly self-review on" : "Weekly self-review off");
    changed();
  }

  if (error && !data) return <p className="text-sm text-status-bad">{error}</p>;
  if (!data) return <p className="text-sm text-muted-foreground">Loading…</p>;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><Sparkles className="size-4" aria-hidden="true" />Weekly self-review</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-3 text-sm">
          <p className="text-muted-foreground">
            About once a week the agent looks at the feedback its work got from you (proposals you accepted or dismissed and why,
            your review comments, approvals and failed tasks) and suggests edits to its own instructions and learned notes.
            {data.requireMemoryApproval
              ? "Nothing changes until you approve it."
              : "Changes to its instructions wait for your approval, and so does a note change that loosens a restriction; other note changes are applied right away and listed under Review history."}{" "}
            It never touches its goal, budgets, schedule, permissions or pinned facts, and
            it skips the review (no cost) when there&apos;s too little new feedback.
          </p>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={data.enabled} onChange={(e) => void toggle(e.target.checked)} />
            Review weekly
          </label>
          <p>
            <span className="text-muted-foreground">Last review: </span>{data.lastReviewAt ? formatWhen(data.lastReviewAt) : "never"}
            {data.nextReviewAt ? <><span className="text-muted-foreground"> · next: </span>{formatWhen(data.nextReviewAt)}</> : null}
            <span className="text-muted-foreground"> · this week: </span>{data.weekTokens.toLocaleString()} tokens ({formatUsd(data.weekCostUsd)})
          </p>
          <div><Button size="sm" variant="outline" disabled={reviewing} onClick={() => void reviewNow()}>{reviewing ? "Reviewing…" : "Review now"}</Button></div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Suggestions waiting for you</CardTitle></CardHeader>
        <CardContent>
          {data.pending.length === 0
            ? <p className="text-sm text-muted-foreground">None. Proposing nothing is a normal result.</p>
            : <ul className="flex flex-col gap-3">{data.pending.map((s) => <PendingSuggestion key={s.id} s={s} agentId={agentId} onDecided={changed} />)}</ul>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><History className="size-4" aria-hidden="true" />Instructions history</CardTitle></CardHeader>
        <CardContent>
          {data.versions.length === 0
            ? <p className="text-sm text-muted-foreground">No versions yet.</p>
            : <ul>{data.versions.map((v) => <VersionRow key={v.id} v={v} agentId={agentId} onRestored={changed} />)}</ul>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Review history</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          {data.reviews.length === 0 ? <p className="text-muted-foreground">No reviews yet.</p> : (
            <ul className="flex flex-col">
              {data.reviews.map((r) => (
                <li key={r.id} className="flex flex-col gap-0.5 border-b border-border py-2 last:border-0">
                  <div className="flex flex-wrap gap-2">
                    <span className="font-medium">{REVIEW_STATUS_TEXT[r.status] ?? r.status}</span>
                    <span className="text-muted-foreground">{r.trigger === "manual" ? "Review now" : "Weekly"} · {formatWhen(r.createdAt)} · {r.feedbackCount} new feedback item{r.feedbackCount === 1 ? "" : "s"}</span>
                    {r.costUsd !== null && <span className="ml-auto text-muted-foreground">{((r.inputTokens ?? 0) + (r.outputTokens ?? 0)).toLocaleString()} tokens · {formatUsd(r.costUsd)}</span>}
                  </div>
                  {(r.summary || r.error) && <p className={r.error ? "text-status-bad" : "text-muted-foreground"}>{r.error ?? r.summary}</p>}
                </li>
              ))}
            </ul>
          )}
          {data.decided.length > 0 && (
            <details>
              <summary className="cursor-pointer text-muted-foreground">Decided suggestions ({data.decided.length})</summary>
              <ul className="mt-2 flex flex-col">
                {data.decided.map((s) => (
                  <li key={s.id} className="border-b border-border py-2 last:border-0">
                    <span className="font-medium">{statusText(s)}</span>
                    <span className="text-muted-foreground"> · {s.kind === "instructions" ? "Instructions" : "Notes"} · {s.decidedAt ? formatWhen(s.decidedAt) : ""}</span>
                    <p>{s.title}</p>
                    {s.rejectReason && <p className="text-muted-foreground">{s.status === "stale" ? s.rejectReason : `Your reason: “${s.rejectReason}”`}</p>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
