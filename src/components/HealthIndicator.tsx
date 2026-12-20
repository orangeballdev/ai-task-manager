"use client";
import { useState, useEffect, useCallback, useRef } from "react";
import { X, RefreshCw, Stethoscope, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ProviderHealthStatus, HealthCheckCache, OAuthUsageWindow, OAuthExtraUsage } from "@/lib/health-check";
import type { LocalProviderUsage, TokenTotals } from "@/lib/local-provider-usage";
import { describeUsageFreshness } from "@/lib/usage-freshness";

interface HealthSettings {
  enabled: boolean;
  intervalMinutes: number;
  model: string;
  cache: HealthCheckCache | null;
  localUsage?: Record<string, LocalProviderUsage>;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function localTotalsLabel(t: TokenTotals | null): string {
  if (!t) return "none";
  const tokens = t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheCreationTokens;
  const cost = t.estimatedCost != null ? ` · ~$${t.estimatedCost.toFixed(2)}` : "";
  return `${formatTokens(tokens)} tokens${cost} · ${t.tasks} task${t.tasks === 1 ? "" : "s"}`;
}

// The app's own record of what tasks used on this connection — useful numbers even when the
// subscription usage check is unavailable.
function LocalUsageLines({ usage }: { usage: LocalProviderUsage }) {
  return (
    <div
      className="flex flex-col gap-0.5 text-xs"
      title="Tokens and estimated cost of tasks run through this connection, as recorded by this app. Approximate: a task counts towards a window if it was last active in it."
    >
      <span className="text-muted-foreground font-medium">Used by tasks here</span>
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">Last 5 hours</span>
        <span className="tabular-nums">{localTotalsLabel(usage.fiveHour)}</span>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">Last 7 days</span>
        <span className="tabular-nums">{localTotalsLabel(usage.sevenDay)}</span>
      </div>
    </div>
  );
}

const TYPE_LABELS: Record<string, string> = {
  cli: "Claude CLI",
  api: "Anthropic API",
  openai: "OpenAI / Compatible",
};

function StatusDot({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${ok ? "text-green-400" : "text-red-400"}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${ok ? "bg-green-400" : "bg-red-400"}`} />
      {label}
    </span>
  );
}

// Usage credits ("extra usage") keep a subscription working past 100% of its plan windows,
// so a spent window with credits left isn't "out of tokens" — say so rather than leaving the
// red 100% bar as the only signal.
function ExtraUsageLine({ extra }: { extra: OAuthExtraUsage }) {
  if (extra.is_enabled !== true) return null;

  const exponent = extra.decimal_places ?? 2;
  const money = (minor?: number | null) =>
    typeof minor === "number"
      ? new Intl.NumberFormat(undefined, {
          style: "currency",
          currency: extra.currency || "USD",
          minimumFractionDigits: exponent,
        }).format(minor / 10 ** exponent)
      : null;

  const used = money(extra.used_credits);
  const limit = money(extra.monthly_limit);
  const spent = extra.spend_limit_reached === true;

  return (
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="text-muted-foreground font-medium">Usage credits</span>
      <span className={`tabular-nums ${spent ? "text-red-400" : "text-green-400"}`}>
        {spent
          ? "spend limit reached"
          : used && limit
            ? `${used} of ${limit} used — covers plan limits`
            : "enabled — covers plan limits"}
      </span>
    </div>
  );
}

// Warning triangle that reveals a longer explanation on hover, keyboard focus or tap.
// The shared ui/Tooltip doesn't wrap, which a sentence-long message needs inside the modal.
function WarningHint({ message }: { message: string }) {
  return (
    <span className="relative inline-flex group/warn">
      <button
        type="button"
        aria-label={message}
        className="inline-flex items-center text-yellow-400 hover:text-yellow-300 focus:outline-none focus-visible:ring-1 focus-visible:ring-yellow-400 rounded-sm cursor-help"
      >
        <AlertTriangle size={13} />
      </button>
      <span
        role="tooltip"
        className="pointer-events-none absolute right-0 top-full mt-1.5 w-64 max-w-[calc(100vw-4rem)] rounded border border-border bg-popover px-2 py-1.5 text-xs font-normal leading-snug text-popover-foreground shadow-md opacity-0 transition-opacity z-50 group-hover/warn:opacity-100 group-focus-within/warn:opacity-100"
      >
        {message}
      </span>
    </span>
  );
}

function UsageBar({ label, window: w }: { label: string; window: OAuthUsageWindow }) {
  const pct = Math.min(100, Math.max(0, w.utilization));
  const barColor =
    pct >= 90 ? "bg-red-500" :
    pct >= 60 ? "bg-yellow-500" :
    "bg-green-500";
  const textColor =
    pct >= 90 ? "text-red-400" :
    pct >= 60 ? "text-yellow-400" :
    "text-green-400";

  const resetsAt = new Date(w.resets_at);
  const now = new Date();
  const diffMs = resetsAt.getTime() - now.getTime();
  let resetLabel: string;
  if (diffMs <= 0) {
    resetLabel = "resetting soon";
  } else if (diffMs < 60 * 60 * 1000) {
    const mins = Math.ceil(diffMs / 60000);
    resetLabel = `resets in ${mins}m`;
  } else if (diffMs < 24 * 60 * 60 * 1000) {
    const hrs = Math.round(diffMs / 3600000 * 10) / 10;
    resetLabel = `resets in ${hrs}h`;
  } else {
    resetLabel = `resets ${resetsAt.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })} ${resetsAt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground font-medium">{label}</span>
        <span className={`font-semibold tabular-nums ${textColor}`}>{pct.toFixed(1)}%</span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${barColor}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="text-xs text-muted-foreground">{resetLabel}</p>
    </div>
  );
}

function ProviderRow({ status, localUsage }: { status: ProviderHealthStatus; localUsage?: LocalProviderUsage }) {
  const typeLabel = TYPE_LABELS[status.providerType] ?? status.providerType;
  const authOk = status.authStatus === "ok";
  const livenessOk = status.livenessStatus === "ok";
  const disabled = status.isEnabled === false;
  // When out of tokens, the skip explanation lives behind a warning icon next to the
  // "Out of tokens" badge rather than as a long line of text in the row.
  const exhaustedSkip = !status.healthy && status.usageExhausted === true && status.livenessStatus === "skipped";
  // Per-provider: when its figures were taken and when they'll next be refreshed. Only the
  // Claude subscription figures are cached upstream data; Codex reads its own local files.
  const freshness = status.providerType === "cli"
    ? describeUsageFreshness({
        hasMetrics: !!status.usageMetrics,
        usageMetricsAt: status.usageMetricsAt ?? (status.usageMetrics ? status.checkedAt : null),
        usageRateLimited: status.usageRateLimited,
        usageNextRefreshAt: status.usageNextRefreshAt,
      })
    : null;

  return (
    <div className={`flex flex-col gap-2 rounded-lg border border-border bg-muted/20 px-3 py-3 ${disabled ? "opacity-80" : ""}`}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-medium truncate">{status.providerName}</span>
          <span className="text-xs px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground shrink-0">{typeLabel}</span>
          {disabled && (
            <span className="text-xs px-1.5 py-0.5 rounded-full bg-zinc-700 text-zinc-300 shrink-0">Disabled</span>
          )}
        </div>
        <span
          className={`inline-flex items-center gap-1.5 text-xs font-semibold shrink-0 ${
            status.healthy ? "text-green-400" : status.usageExhausted ? "text-yellow-400" : "text-red-400"
          }`}
        >
          {status.healthy ? "✓ Healthy" : status.usageExhausted ? "◌ Out of tokens" : "✗ Unhealthy"}
          {exhaustedSkip && <WarningHint message={status.livenessSkipReason ?? "Liveness check skipped"} />}
        </span>
      </div>

      <div className="flex items-center gap-4 flex-wrap">
        <div className="flex flex-col gap-0.5">
          <StatusDot ok={authOk} label={authOk ? "Auth OK" : "Auth failed"} />
          {status.authError && (
            <p className="text-xs text-muted-foreground ml-2.5 leading-snug">{status.authError}</p>
          )}
        </div>

        {status.livenessStatus !== "skipped" && (
          <div className="flex flex-col gap-0.5">
            <span
              title={status.livenessWarning}
              className={`inline-flex items-center gap-1 text-xs font-medium cursor-default ${livenessOk ? "text-green-400" : "text-red-400"}`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${livenessOk ? "bg-green-400" : "bg-red-400"}`} />
              {livenessOk ? "Liveness OK" : "Liveness failed"}
              {status.livenessWarning && (
                <span className="text-yellow-400 ml-0.5" title={status.livenessWarning}>⚠</span>
              )}
            </span>
            {status.livenessError && (
              <p className="text-xs text-muted-foreground ml-2.5 leading-snug">{status.livenessError}</p>
            )}
            {status.livenessWarning && (
              <p className="text-xs text-yellow-400/80 ml-2.5 leading-snug">{status.livenessWarning}</p>
            )}
          </div>
        )}

        {status.livenessStatus === "skipped" && !exhaustedSkip && (
          <span className={`text-xs ${status.usageExhausted ? "text-yellow-400/90" : "text-muted-foreground"}`}>
            {status.livenessSkipReason ?? "Liveness check skipped"}
          </span>
        )}
      </div>

      {(status.usageMetrics || status.usageRateLimited || localUsage) && (
        <div className="flex flex-col gap-2 pt-1 border-t border-border/50">
          <p className="text-xs font-medium text-muted-foreground">Usage</p>
          {freshness && (
            <p className={`text-xs ${freshness.tone === "warn" ? "text-yellow-400/80" : "text-muted-foreground"}`}>
              {freshness.text}
            </p>
          )}
          {status.usageMetrics && (
            <>
              <UsageBar label="5-hour window" window={status.usageMetrics.five_hour} />
              <UsageBar label="7-day window" window={status.usageMetrics.seven_day} />
              {status.usageMetrics.extra_usage && <ExtraUsageLine extra={status.usageMetrics.extra_usage} />}
            </>
          )}
          {localUsage && <LocalUsageLines usage={localUsage} />}
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        Checked {new Date(status.checkedAt).toLocaleString()}
      </p>
    </div>
  );
}

export function HealthIndicator() {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<HealthSettings | null>(null);
  const [checking, setChecking] = useState(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // `force` is the "Check now" button. Scheduled polls aren't forced, so when several tabs are
  // open only one of them actually re-runs the checks; the rest get the cached results.
  const runCheck = useCallback(async (force = false) => {
    setChecking(force);
    try {
      const res = await fetch(`/api/providers/health${force ? "?force=1" : ""}`, { method: "POST" });
      if (res.ok) {
        const cache = await res.json() as HealthCheckCache;
        setSettings((prev) => prev ? { ...prev, cache } : null);
      }
    } catch {
      // Ignore
    } finally {
      setChecking(false);
    }
  }, []);

  // Loading on mount and again when the modal opens: GET only reads the cache (the server
  // refreshes stale usage figures in the background), so this never waits on the usage API.
  useEffect(() => {
    if (settings && !open) return;
    let cancelled = false;
    fetch("/api/providers/health")
      .then((res) => (res.ok ? (res.json() as Promise<HealthSettings>) : null))
      .then((data) => {
        if (!cancelled && data) setSettings(data);
      })
      .catch(() => {
        // Silently ignore — health indicator is non-critical
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Set up background polling at the configured interval
  useEffect(() => {
    if (!settings?.enabled) return;
    if (intervalRef.current) clearInterval(intervalRef.current);

    const intervalMs = (settings.intervalMinutes || 60) * 60 * 1000;
    intervalRef.current = setInterval(() => {
      void runCheck();
    }, intervalMs);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [settings?.enabled, settings?.intervalMinutes, runCheck]);

  if (!settings) return null;
  if (!settings.enabled) return null;

  const results = settings.cache?.results ?? [];
  const hasResults = results.length > 0;
  // Disabled providers are shown for visibility/stats but shouldn't drive the summary
  // indicator into "unhealthy" — the user turned them off on purpose.
  const unhealthy = results.filter((r) => r.isEnabled !== false && !r.healthy);
  const allHealthy = hasResults && unhealthy.length === 0;
  // Being out of tokens isn't a fault — it resolves itself when the usage window resets,
  // so warn in amber rather than raising a red alarm.
  const onlyOutOfTokens = unhealthy.length > 0 && unhealthy.every((r) => r.usageExhausted);

  let indicator: React.ReactNode;
  if (!hasResults) {
    indicator = <Stethoscope size={20} className="text-muted-foreground" />;
  } else if (allHealthy) {
    indicator = <Stethoscope size={20} className="text-green-400" />;
  } else if (onlyOutOfTokens) {
    indicator = <Stethoscope size={20} className="text-yellow-400" />;
  } else {
    indicator = <Stethoscope size={20} className="text-red-400" />;
  }

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex items-center justify-center hover:opacity-80 transition-opacity"
        aria-label="Provider health status"
        title={
          !hasResults
            ? "Health status unknown, click to check"
            : allHealthy
              ? "All providers healthy"
              : onlyOutOfTokens
                ? "Usage limit reached, waiting for quota to reset"
                : "Some providers unhealthy"
        }
      >
        {indicator}
      </button>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
          onClick={() => setOpen(false)}
        >
          <div
            className="relative bg-card border border-border rounded-xl shadow-2xl w-full max-w-lg mx-4 p-6 max-h-[85vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4 shrink-0">
              <h2 className="text-base font-semibold">Provider Health</h2>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void runCheck(true)}
                  disabled={checking}
                  className="h-7 px-2 text-xs gap-1"
                >
                  <RefreshCw size={12} className={checking ? "animate-spin" : ""} />
                  {checking ? "Checking…" : "Check now"}
                </Button>
                <button
                  onClick={() => setOpen(false)}
                  className="text-muted-foreground hover:text-foreground transition-colors"
                  aria-label="Close"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="overflow-y-auto flex-1 flex flex-col gap-3">
              {results.length === 0 ? (
                <div className="text-center py-8 text-sm text-muted-foreground">
                  {checking ? (
                    <p>Running health checks…</p>
                  ) : (
                    <>
                      <p className="mb-2">No results yet.</p>
                      <Button size="sm" onClick={() => void runCheck(true)}>Run health check</Button>
                    </>
                  )}
                </div>
              ) : (
                results.map((r) => <ProviderRow key={r.providerId} status={r} localUsage={settings.localUsage?.[r.providerId]} />)
              )}
            </div>

            {settings.cache?.checkedAt && results.length > 0 && (
              <p className="text-xs text-muted-foreground mt-3 shrink-0">
                Last checked: {new Date(settings.cache.checkedAt).toLocaleString()}
              </p>
            )}
          </div>
        </div>
      )}
    </>
  );
}
