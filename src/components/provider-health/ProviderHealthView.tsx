"use client";
// The body of the provider health page (/settings/ai/health): toolbar (refresh / check now /
// last checked), then one card per connection, or the loading / error / empty / disabled
// state. Presentational so every state renders in tests; data and actions come from the page.
import Link from "next/link";
import { RefreshCw, Stethoscope } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ProviderHealthCard } from "./ProviderHealthCard";
import { healthSummary, type ProviderHealthRow } from "@/lib/provider-health-view";
import type { ProviderHealthStatus } from "@/lib/health-check";
import { TONE_TEXT } from "./ProviderHealthCard";

export interface ProviderHealthViewProps {
  state: "loading" | "error" | "ready";
  error?: string | null;
  rows: ProviderHealthRow[];
  /** Whether periodic health checks are switched on (Settings → AI → Health Checks). */
  checksEnabled: boolean;
  checkedAt?: string | null;
  intervalMinutes?: number;
  refreshing?: boolean;
  checking?: boolean;
  onRefresh?: () => void;
  onCheckNow?: () => void;
  now?: Date;
}

export function ProviderHealthView({
  state,
  error,
  rows,
  checksEnabled,
  checkedAt,
  intervalMinutes,
  refreshing = false,
  checking = false,
  onRefresh,
  onCheckNow,
  now,
}: ProviderHealthViewProps) {
  const results = rows.map((r) => r.status).filter((s): s is ProviderHealthStatus => !!s);
  const summary = healthSummary(results);
  const rateLimited = rows.filter((r) => r.rateLimitedUntil && r.isEnabled).length;

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="provider-health-page">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-0.5">
          {state === "ready" && rows.length > 0 && (
            <p className={`flex items-center gap-1.5 text-sm font-medium ${TONE_TEXT[summary.tone]}`}>
              <Stethoscope className="size-4" aria-hidden="true" />
              {summary.title}
              {rateLimited > 0 && <span className="text-status-needs"> · {rateLimited} rate-limited</span>}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {checkedAt ? `Last full check ${new Date(checkedAt).toLocaleString()}` : "No full check has run yet."}
            {checksEnabled && intervalMinutes ? ` · runs every ${intervalMinutes} min` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={onRefresh} disabled={refreshing || state === "loading"} className="gap-1.5">
            <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
            Refresh
          </Button>
          {checksEnabled && (
            <Button size="sm" onClick={onCheckNow} disabled={checking} className="gap-1.5">
              <Stethoscope className={`size-3.5 ${checking ? "animate-pulse" : ""}`} aria-hidden="true" />
              {checking ? "Checking…" : "Check now"}
            </Button>
          )}
        </div>
      </div>

      {!checksEnabled && state === "ready" && (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground" role="note">
          Periodic health checks are off, so status may be out of date.{" "}
          <Link href="/settings/ai#health-checks" className="font-medium text-foreground underline underline-offset-2">Turn them on in AI Providers</Link>.
        </p>
      )}

      {state === "loading" && (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading provider health">
          {[0, 1].map((i) => <div key={i} className="h-32 animate-pulse rounded-xl bg-muted" />)}
        </div>
      )}

      {state === "error" && (
        <div className="flex flex-col items-start gap-2 rounded-xl border border-status-bad/40 bg-status-bad/10 p-4" role="alert">
          <p className="text-sm font-medium text-status-bad">Couldn&apos;t load provider health.</p>
          {error && <p className="break-words text-xs text-muted-foreground">{error}</p>}
          <Button size="sm" variant="outline" onClick={onRefresh}>Try again</Button>
        </div>
      )}

      {state === "ready" && rows.length === 0 && (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border px-4 py-10 text-center">
          <p className="text-sm text-muted-foreground">No AI provider connections yet.</p>
          <Link href="/settings/ai#ai-providers" className="text-sm font-medium text-primary hover:underline">Add a provider</Link>
        </div>
      )}

      {state === "ready" && rows.length > 0 && (
        <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2">
          {rows.map((row) => <ProviderHealthCard key={row.id} row={row} now={now} />)}
        </div>
      )}
    </div>
  );
}
