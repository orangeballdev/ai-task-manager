"use client";

// An agent's request to install missing tools (src/lib/agent-packages.ts): what it asked for
// and why, with Approve & install / Continue without. Polls while the request is open, and
// refreshes the page once the task moves on. While downloading, each item shows its live
// state from the workers' heartbeats (waiting → the installer's current step → installed),
// so it's obvious straight away that something is happening.
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, Download, Loader2, Package, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { ToolRequestItem, ToolRequestState } from "@/lib/agent-packages";
import type { ToolRequestItemProgress } from "@/app/api/tasks/[id]/tool-request/route";

const KIND_LABEL: Record<ToolRequestItem["kind"], string> = {
  component: "Download",
  pip: "Python package",
  npm: "npm package",
  file: "File",
};

function itemTitle(item: ToolRequestItem): string {
  if (item.kind === "component") return item.label;
  if (item.kind === "file") return item.name;
  return item.spec;
}

const OPEN = new Set(["pending", "installing"]);
/** Task statuses after which the agent may still ask for more tools. */
const ACTIVE_TASK_STATUSES = new Set(["pending", "running", "paused", "throttled", "awaiting_approval"]);

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return m > 0 ? `${m}m ${sec.toString().padStart(2, "0")}s` : `${sec}s`;
}

/** Ticks every second while `active`, for the elapsed-time label. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function ToolRequestCard({ taskId, initial }: { taskId: string; initial: ToolRequestState }) {
  const router = useRouter();
  const [state, setState] = useState(initial);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);

  const [progress, setProgress] = useState<ToolRequestItemProgress[] | null>(null);
  const installing = state.status === "installing";
  const now = useNow(installing);

  // Poll right away (so the first step shows without waiting a whole interval), then every
  // 1.5s while downloading and every 3s while waiting for a decision. Once a request is
  // settled, keep checking (slower) while the task is still going: the resumed run can ask
  // for something else, and that new request must replace this one with its own buttons.
  const [taskActive, setTaskActive] = useState(true);
  useEffect(() => {
    if (!OPEN.has(state.status) && !taskActive) return;
    let cancelled = false;
    async function poll() {
      try {
        const res = await fetch(`/api/tasks/${taskId}/tool-request`);
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { taskStatus: string; request: ToolRequestState | null; progress: ToolRequestItemProgress[] | null };
        if (cancelled) return;
        setTaskActive(ACTIVE_TASK_STATUSES.has(data.taskStatus));
        if (!data.request) return;
        setProgress(data.progress);
        setState((prev) => {
          const next = data.request!;
          const isNewRequest = prev.requestedAt !== next.requestedAt;
          if (isNewRequest || (prev.status !== next.status && !OPEN.has(next.status))) router.refresh();
          if (isNewRequest) setNote("");
          return next;
        });
      } catch { /* keep polling */ }
    }
    void poll();
    const interval = state.status === "installing" ? 1500 : OPEN.has(state.status) ? 3000 : 5000;
    const timer = setInterval(poll, interval);
    return () => { cancelled = true; clearInterval(timer); };
  }, [state.status, taskActive, taskId, router]);

  async function decide(decision: "approve" | "deny") {
    setBusy(decision);
    try {
      const res = await fetch(`/api/tasks/${taskId}/tool-request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, note: note.trim() || null }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; status?: ToolRequestState["status"] };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setProgress(null);
      setState((s) => ({ ...s, status: data.status ?? s.status, decidedAt: new Date().toISOString(), error: undefined }));
      toast.success(decision === "approve" ? "Downloading — the task carries on once it's installed" : "The task carries on without it");
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const canDecide = state.status === "pending";

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">
        {state.status === "pending" && "The agent paused because it needs these to do the task properly. Approve to download them (they're kept in Files → Agent tools and reused by later tasks), or let it carry on without."}
        {installing && (
          <span className="inline-flex flex-wrap items-center gap-x-2">
            <Loader2 size={14} className="animate-spin text-primary" />
            <span className="font-medium">
              Installing {progress ? `${progress.filter((p) => p.status === "installed").length} of ${state.items.length}` : "…"}
            </span>
            {state.decidedAt && <span className="text-muted-foreground tabular-nums">· {formatElapsed(now - Date.parse(state.decidedAt))}</span>}
            <span className="text-muted-foreground">The task carries on automatically once everything is installed.</span>
          </span>
        )}
        {state.status === "failed" && "A download failed, so the agent was given the error to fix its request (a mistyped link or version, say), ask for an alternative, or carry on without it."}
        {state.status === "installed" && "Approved and installed. The task carried on with them."}
        {state.status === "denied" && "Declined. The task carried on without them."}
      </p>
      <ul className="flex flex-col gap-1.5">
        {state.items.map((item, i) => (
          <li key={i} className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-sm">
            <Package size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium break-all">{itemTitle(item)}</span>
                <span className="text-xs text-muted-foreground">{KIND_LABEL[item.kind]}</span>
              </div>
              {item.kind === "file" && <p className="text-xs text-muted-foreground break-all">{item.spec}</p>}
              {item.reason && <p className="text-xs text-muted-foreground mt-0.5">{item.reason}</p>}
              {(installing || state.status === "failed") && <ItemStatus progress={progress?.[i]} />}
            </div>
            {installing && (progress?.[i]?.status === "installed"
              ? <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-green-500" />
              : progress?.[i]?.status === "failed"
              ? <XCircle size={14} className="mt-0.5 shrink-0 text-destructive" />
              : <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin text-muted-foreground" />)}
            {state.status === "installed" && <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-green-500" />}
            {state.status === "denied" && <XCircle size={14} className="mt-0.5 shrink-0 text-muted-foreground" />}
          </li>
        ))}
      </ul>
      {state.status === "failed" && state.error && <p className="text-xs text-destructive break-words">{state.error}</p>}
      {state.note && !canDecide && <p className="text-xs text-muted-foreground">Your note: {state.note}</p>}
      {canDecide && (
        <>
          <Textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            placeholder="Optional note for the agent (e.g. which voice to use)"
            className="text-sm"
          />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => void decide("approve")} disabled={busy !== null}>
              {busy === "approve" ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
              Approve & install
            </Button>
            <Button size="sm" variant="outline" onClick={() => void decide("deny")} disabled={busy !== null}>
              {busy === "deny" && <Loader2 size={14} className="animate-spin" />}
              Continue without
            </Button>
          </div>
        </>
      )}
      {state.status === "installing" && (
        <p className="text-xs text-muted-foreground">
          Downloads are kept in <Link href="/files?folder=agent-tools" className="underline underline-offset-2">Files → Agent tools</Link> for later tasks.
        </p>
      )}
    </div>
  );
}

/** One item's live line under its reason: the installer's current step, with an activity bar. */
function ItemStatus({ progress }: { progress: ToolRequestItemProgress | undefined }) {
  if (!progress) return <p className="mt-1.5 text-xs text-muted-foreground">Checking status…</p>;
  if (progress.status === "installed") return <p className="mt-1.5 text-xs text-green-500">Installed</p>;
  if (progress.status === "failed") {
    return <p className="mt-1.5 text-xs text-destructive break-words">Failed{progress.detail ? `: ${progress.detail}` : ""}</p>;
  }
  const active = progress.status === "installing";
  return (
    <div className="mt-1.5 flex flex-col gap-1">
      <p className={`text-xs truncate ${active ? "text-foreground" : "text-muted-foreground"}`}>
        {active ? progress.detail ?? "Installing…" : progress.detail ?? "Queued"}
      </p>
      <div className="relative h-1 w-full overflow-hidden rounded-full bg-muted">
        {active
          ? <div className="absolute inset-y-0 w-1/3 rounded-full bg-primary animate-[ctm-indeterminate_1.4s_ease-in-out_infinite]" />
          : <div className="absolute inset-0 bg-muted-foreground/20 animate-pulse" />}
      </div>
    </div>
  );
}
