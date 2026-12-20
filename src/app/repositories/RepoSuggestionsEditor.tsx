"use client";
// "Suggested tasks" section of a saved repo's panel on the Repositories page
// (src/lib/task-suggestions.ts). The switch, schedule and cap are part of the panel's form and
// save with "Save changes"; "Scan now" and the last/next scan line act and load on their own.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Lightbulb, ScanSearch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  DEFAULT_SUGGESTIONS_MAX_PROPOSALS,
  DEFAULT_SUGGESTIONS_SCHEDULE,
  MAX_SUGGESTIONS_MAX_PROPOSALS,
} from "@/lib/task-suggestions";
import type { RepoSuggestionStatus } from "@/lib/task-suggestions-store";

export interface SuggestionValues {
  enabled: boolean;
  /** Cron expression; "" = the default (Mondays 06:00). */
  schedule: string;
  /** Max proposals per scan as typed; "" = the default. */
  maxProposals: string;
}

const PRESETS: { label: string; cron: string }[] = [
  { label: "Weekly (Mon 06:00)", cron: DEFAULT_SUGGESTIONS_SCHEDULE },
  { label: "Daily (06:00)", cron: "0 6 * * *" },
  { label: "Every 2 weeks (1st & 15th)", cron: "0 6 1,15 * *" },
  { label: "Monthly (1st, 06:00)", cron: "0 6 1 * *" },
];

function formatWhen(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : null;
}

export function RepoSuggestionsEditor({
  id,
  repoUrl,
  values,
  onChange,
}: {
  id: string;
  repoUrl: string;
  values: SuggestionValues;
  onChange: (patch: Partial<SuggestionValues>) => void;
}) {
  const [status, setStatus] = useState<RepoSuggestionStatus | null>(null);
  const [scanning, setScanning] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/task-proposals?repoUrl=${encodeURIComponent(repoUrl)}&limit=1`);
      if (!res.ok) return;
      const data = (await res.json()) as { repos: RepoSuggestionStatus[] };
      setStatus(data.repos.find((r) => r.url === repoUrl) ?? null);
    } catch {
      // Status line is informational only.
    }
  }, [repoUrl]);

  useEffect(() => { void load(); }, [load]);

  async function scanNow() {
    setScanning(true);
    try {
      const res = await fetch("/api/task-proposals/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? "Couldn't start the scan");
        return;
      }
      toast.success("Scan started — proposals appear in Suggested tasks when it finishes", {
        action: data.task?.id ? { label: "View task", onClick: () => { window.location.href = `/tasks/${data.task.id}`; } } : undefined,
      });
      void load();
    } finally {
      setScanning(false);
    }
  }

  const last = status?.lastScan ?? null;
  const running = last?.status === "running" || last?.status === "processing";
  const lastLine = last
    ? running
      ? "A scan is running now."
      : `Last scan ${formatWhen(last.createdAt) ?? ""}: ${last.status === "failed" ? `failed${last.error ? ` — ${last.error}` : ""}` : `${last.proposalCount} proposal${last.proposalCount === 1 ? "" : "s"}${last.duplicateCount ? `, ${last.duplicateCount} duplicate${last.duplicateCount === 1 ? "" : "s"} skipped` : ""}`}` +
        (last.estimatedCost != null ? ` · $${last.estimatedCost.toFixed(2)}` : "")
    : "Not scanned yet.";
  const nextLine = values.enabled && status?.enabled && status.nextScanAt ? `Next scheduled scan: ${formatWhen(status.nextScanAt)}.` : null;

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-sm font-medium">
          <Switch
            checked={values.enabled}
            onCheckedChange={(v) => onChange({ enabled: v })}
            aria-label="Suggest tasks for this repo"
          />
          <Lightbulb className="size-3.5 text-muted-foreground" />
          Suggest tasks
        </label>
        <Button type="button" variant="outline" size="sm" className="h-8" onClick={scanNow} disabled={scanning || running}>
          <ScanSearch className="size-3.5" />
          {scanning ? "Starting…" : running ? "Scanning…" : "Scan now"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        On a schedule, a read-only agent scans this repo (no commits or pushes) for worthwhile work — TODO/FIXME comments,
        outdated dependencies, missing tests, bugs, security issues, dead code, docs, small UX fixes — and proposes tasks in{" "}
        <Link href="/suggested-tasks" className="underline underline-offset-2">Suggested tasks</Link>, where you accept or
        dismiss them. The scan uses this repo&apos;s provider, model and budget defaults, and its cost shows up in stats.
      </p>
      {values.enabled && (
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-sugg-schedule`} className="text-xs">Schedule (cron)</Label>
            <div className="flex items-center gap-1.5">
              <Input
                id={`${id}-sugg-schedule`}
                value={values.schedule}
                onChange={(e) => onChange({ schedule: e.target.value })}
                placeholder={DEFAULT_SUGGESTIONS_SCHEDULE}
                className="h-9 w-36 font-mono text-xs sm:h-8"
                autoComplete="off"
                spellCheck={false}
              />
              <select
                aria-label="Schedule presets"
                value=""
                onChange={(e) => { if (e.target.value) onChange({ schedule: e.target.value === DEFAULT_SUGGESTIONS_SCHEDULE ? "" : e.target.value }); }}
                className="h-9 rounded-md border border-input bg-background px-2 text-xs sm:h-8"
              >
                <option value="">Presets…</option>
                {PRESETS.map((p) => <option key={p.cron} value={p.cron}>{p.label}</option>)}
              </select>
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-sugg-max`} className="text-xs">Max proposals per scan</Label>
            <Input
              id={`${id}-sugg-max`}
              type="number"
              min={1}
              max={MAX_SUGGESTIONS_MAX_PROPOSALS}
              step={1}
              inputMode="numeric"
              value={values.maxProposals}
              onChange={(e) => onChange({ maxProposals: e.target.value })}
              placeholder={String(DEFAULT_SUGGESTIONS_MAX_PROPOSALS)}
              className="h-9 w-24 sm:h-8"
            />
          </div>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {lastLine}
        {nextLine ? ` ${nextLine}` : ""}
      </p>
    </div>
  );
}
