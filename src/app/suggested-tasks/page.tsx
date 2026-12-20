"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Check, ChevronDown, Lightbulb, Pencil, Play, ScanSearch, X } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  PROPOSAL_CATEGORY_LABELS,
  PROPOSAL_SIZE_LABELS,
  normalizeCategory,
  normalizeSize,
} from "@/lib/task-suggestions";
import type { PublicProposal, RepoSuggestionStatus } from "@/lib/task-suggestions-store";

// Suggested tasks: to-dos proposed by scheduled read-only scans of opted-in saved repos
// (src/lib/task-suggestions.ts). Same service layer as /api/v1/task-proposals and the MCP tools.

type View = "pending" | "accepted" | "dismissed";

const VIEWS: { id: View; label: string }[] = [
  { id: "pending", label: "Pending" },
  { id: "accepted", label: "Accepted" },
  { id: "dismissed", label: "Dismissed" },
];

interface ListResponse {
  pendingCount: number;
  proposals: PublicProposal[];
  repos: RepoSuggestionStatus[];
}

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

export default function SuggestedTasksPage() {
  const router = useRouter();
  const [view, setView] = useState<View>("pending");
  const [repoFilter, setRepoFilter] = useState("");
  const [data, setData] = useState<ListResponse | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [scanning, setScanning] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ status: view, limit: "200" });
      if (repoFilter) q.set("repoUrl", repoFilter);
      setData(await fetchJson<ListResponse>(`/api/task-proposals?${q}`));
    } catch {
      toast.error("Couldn't load suggested tasks");
      setData({ pendingCount: 0, proposals: [], repos: [] });
    }
  }, [view, repoFilter]);

  useEffect(() => {
    setSelected(new Set());
    void load();
  }, [load]);

  const proposals = useMemo(() => data?.proposals ?? [], [data]);
  const enabledRepos = (data?.repos ?? []).filter((r) => r.enabled);
  const allSelected = proposals.length > 0 && proposals.every((p) => selected.has(p.id));

  function afterChange() {
    void load();
    // The nav badge count is rendered by the root layout.
    router.refresh();
  }

  async function scanNow(url: string) {
    setScanning(url);
    try {
      const res = await fetch("/api/task-proposals/scan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repoUrl: url }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(body.error ?? "Couldn't start the scan"); return; }
      toast.success("Scan started — proposals appear here when it finishes");
      void load();
    } finally {
      setScanning(null);
    }
  }

  async function bulk(action: "accept" | "dismiss", extra: Record<string, unknown> = {}) {
    if (selected.size === 0) return;
    setBulkBusy(true);
    try {
      const res = await fetch("/api/task-proposals/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [...selected], action, ...extra }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(body.error ?? "Failed"); return; }
      const results = (body.results ?? []) as { ok: boolean; error?: string }[];
      const okCount = results.filter((r) => r.ok).length;
      const failed = results.filter((r) => !r.ok);
      toast.success(`${action === "accept" ? "Accepted" : "Dismissed"} ${okCount} suggestion${okCount === 1 ? "" : "s"}`);
      if (failed.length) toast.error(`${failed.length} failed: ${failed[0]!.error ?? "unknown error"}`);
      setSelected(new Set());
      afterChange();
    } finally {
      setBulkBusy(false);
    }
  }

  return (
    <div className="w-full flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Suggested tasks</h1>
          <p className="text-sm text-muted-foreground mt-0.5 max-w-3xl">
            Repositories you opt in on the <Link href="/repositories" className="underline underline-offset-2">Repositories</Link> page
            are scanned on a schedule by a read-only agent that proposes worthwhile to-dos — TODO/FIXME comments, outdated
            dependencies, missing tests, bugs, security issues, dead code, docs and small UX fixes. Accept one to add it to
            the backlog (or start it straight away), or dismiss it — your reason is passed to later scans.
          </p>
        </div>
      </div>

      {data && (
        <Card>
          <CardContent className="py-3 flex flex-col gap-2">
            {enabledRepos.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No repository is opted in yet. Open a repo on the <Link href="/repositories" className="underline underline-offset-2">Repositories</Link> page
                and switch on <strong>Suggest tasks</strong>, or scan one once:
              </p>
            ) : null}
            <div className="flex flex-col divide-y divide-border/60">
              {(enabledRepos.length > 0 ? enabledRepos : data.repos).map((r) => {
                const running = r.lastScan?.status === "running" || r.lastScan?.status === "processing";
                return (
                  <div key={r.url} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <div className="min-w-0">
                      <span className="font-medium">{r.alias}</span>
                      <span className="text-xs text-muted-foreground ml-2">
                        {running
                          ? "Scanning now…"
                          : r.lastScan
                            ? `Last scan ${formatWhen(r.lastScan.createdAt)}${r.lastScan.status === "failed" ? " (failed)" : ` · ${r.lastScan.proposalCount} proposed`}${r.lastScan.estimatedCost != null ? ` · $${r.lastScan.estimatedCost.toFixed(2)}` : ""}`
                            : "Not scanned yet"}
                        {r.enabled && r.nextScanAt && !running ? ` · next ${formatWhen(r.nextScanAt)}` : ""}
                      </span>
                      {r.lastScan?.taskId && (
                        <Link href={`/tasks/${r.lastScan.taskId}`} className="text-xs text-muted-foreground underline underline-offset-2 ml-2">scan task</Link>
                      )}
                    </div>
                    <Button size="sm" variant="outline" className="h-8" disabled={running || scanning === r.url} onClick={() => void scanNow(r.url)}>
                      <ScanSearch className="size-3.5" />
                      {scanning === r.url ? "Starting…" : "Scan now"}
                    </Button>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {VIEWS.map((v) => (
          <Button key={v.id} size="sm" variant={view === v.id ? "default" : "outline"} onClick={() => setView(v.id)}>
            {v.label}
            {v.id === "pending" && data && data.pendingCount > 0 && (
              <span className="ml-1.5 rounded-full bg-primary-foreground/20 px-1.5 text-[10px]">{data.pendingCount}</span>
            )}
          </Button>
        ))}
        {data && data.repos.length > 1 && (
          <select
            aria-label="Filter by repository"
            value={repoFilter}
            onChange={(e) => setRepoFilter(e.target.value)}
            className="h-8 rounded-md border border-input bg-background px-2 text-sm"
          >
            <option value="">All repositories</option>
            {data.repos.map((r) => <option key={r.url} value={r.url}>{r.alias}</option>)}
          </select>
        )}
      </div>

      {view === "pending" && proposals.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={(e) => setSelected(e.target.checked ? new Set(proposals.map((p) => p.id)) : new Set())}
              aria-label="Select all"
            />
            {selected.size > 0 ? `${selected.size} selected` : "Select all"}
          </label>
          {selected.size > 0 && (
            <>
              <Button size="sm" disabled={bulkBusy} onClick={() => void bulk("accept")}>
                <Check className="size-4 mr-1.5" />Accept selected
              </Button>
              <Button size="sm" variant="ghost" disabled={bulkBusy} onClick={() => void bulk("dismiss")}>
                <X className="size-4 mr-1.5" />Dismiss selected
              </Button>
            </>
          )}
        </div>
      )}

      {data === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : proposals.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground flex flex-col items-center gap-2">
            <Lightbulb className="size-6" />
            {view === "pending" ? "No suggested tasks waiting. New ones appear here after each scan." : `No ${view} suggestions.`}
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          {proposals.map((p) => (
            <ProposalCard
              key={p.id}
              p={p}
              selected={selected.has(p.id)}
              onSelect={(on) => setSelected((cur) => {
                const next = new Set(cur);
                if (on) next.add(p.id); else next.delete(p.id);
                return next;
              })}
              onDone={afterChange}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ProposalCard({ p, selected, onSelect, onDone }: { p: PublicProposal; selected: boolean; onSelect: (on: boolean) => void; onDone: () => void }) {
  const pending = p.status === "pending";
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(p.title);
  const [description, setDescription] = useState(p.description);
  const [dismissing, setDismissing] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const size = normalizeSize(p.size);
  const category = normalizeCategory(p.category);

  async function act(action: "accept" | "dismiss", body: Record<string, unknown>) {
    setBusy(true);
    try {
      const res = await fetch(`/api/task-proposals/${p.id}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast.error(data.error ?? "Failed"); return; }
      if (action === "accept") {
        const taskId = data.task?.id as string | undefined;
        toast.success(body.start ? "Task created and started" : "Task added to the backlog", {
          action: taskId ? { label: "Open", onClick: () => { window.location.href = `/tasks/${taskId}`; } } : undefined,
        });
      } else {
        toast.success("Dismissed");
      }
      onDone();
    } finally {
      setBusy(false);
    }
  }

  const edits = editing ? { title, description } : {};

  return (
    <Card className={cn(selected && "ring-2 ring-primary/50")}>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex items-start gap-2 min-w-0">
            {pending && (
              <input type="checkbox" className="mt-1.5" checked={selected} onChange={(e) => onSelect(e.target.checked)} aria-label={`Select ${p.title}`} />
            )}
            <CardTitle className="text-base">{p.title}</CardTitle>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline">{p.repoAlias}</Badge>
            <Badge variant="secondary">{PROPOSAL_CATEGORY_LABELS[category]}</Badge>
            <Badge variant="secondary" title="Rough effort">{PROPOSAL_SIZE_LABELS[size]}</Badge>
            <span>{formatWhen(p.createdAt)}</span>
          </div>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {p.rationale && <p className="text-sm">{p.rationale}</p>}

        {editing ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`title-${p.id}`}>Title</Label>
              <Input id={`title-${p.id}`} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`desc-${p.id}`}>Instructions for the agent</Label>
              <Textarea id={`desc-${p.id}`} value={description} onChange={(e) => setDescription(e.target.value)} rows={8} />
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground w-fit"
              aria-expanded={expanded}
            >
              <ChevronDown className={cn("size-3.5 transition-transform", expanded && "rotate-180")} />
              Task instructions
            </button>
            {expanded && <p className="text-sm whitespace-pre-wrap rounded-md bg-muted/40 p-3">{p.description}</p>}
          </div>
        )}

        {p.status === "accepted" && p.taskId && (
          <p className="text-xs text-muted-foreground">
            Accepted {formatWhen(p.decidedAt)} · <Link href={`/tasks/${p.taskId}`} className="underline underline-offset-2">open task</Link>
          </p>
        )}
        {p.status === "dismissed" && (
          <p className="text-xs text-muted-foreground">
            Dismissed {formatWhen(p.decidedAt)}{p.dismissReason ? ` — “${p.dismissReason}”` : ""}
          </p>
        )}

        {pending && dismissing && (
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1.5 grow min-w-60">
              <Label htmlFor={`reason-${p.id}`}>Why not? (optional — later scans take it into account)</Label>
              <Input
                id={`reason-${p.id}`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={300}
                placeholder="e.g. We pin this dependency on purpose"
                onKeyDown={(e) => { if (e.key === "Enter") void act("dismiss", { reason }); }}
                autoFocus
              />
            </div>
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => void act("dismiss", { reason })}>Dismiss</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDismissing(false)}>Cancel</Button>
          </div>
        )}

        {pending && !dismissing && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || (editing && !description.trim())} onClick={() => void act("accept", { ...edits, start: false })}>
              <Check className="size-4 mr-1.5" />Accept
            </Button>
            <Button size="sm" variant="outline" disabled={busy || (editing && !description.trim())} onClick={() => void act("accept", { ...edits, start: true })}>
              <Play className="size-4 mr-1.5" />Accept &amp; start
            </Button>
            {editing ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setTitle(p.title); setDescription(p.description); }}>
                Cancel edit
              </Button>
            ) : (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)}>
                <Pencil className="size-4 mr-1.5" />Edit
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDismissing(true)}>
              <X className="size-4 mr-1.5" />Dismiss
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
