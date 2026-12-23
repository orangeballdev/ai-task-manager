"use client";
// One AI provider connection on the provider health page (/settings/ai/health): name, type,
// enabled / default chips, health, rate limit, auth + liveness, usage windows, the app's own
// usage figures, models and tier mapping, and recent errors. Presentational: data comes in as
// a ProviderHealthRow (src/lib/provider-health-view.ts).
import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronRight, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { OAuthUsageWindow, OAuthExtraUsage } from "@/lib/health-check";
import type { LocalProviderUsage, TokenTotals } from "@/lib/local-provider-usage";
import { describeUsageFreshness } from "@/lib/usage-freshness";
import { MODEL_TIER_LABELS } from "@/lib/model-tiers";
import {
  PROVIDER_TYPE_LABELS,
  formatReset,
  rowHealth,
  type HealthTone,
  type ProviderHealthRow,
} from "@/lib/provider-health-view";

export const TONE_TEXT: Record<HealthTone, string> = {
  ok: "text-status-ok",
  warn: "text-status-needs",
  bad: "text-status-bad",
  unknown: "text-muted-foreground",
};
const TONE_BG: Record<HealthTone, string> = {
  ok: "bg-status-ok",
  warn: "bg-status-needs",
  bad: "bg-status-bad",
  unknown: "bg-muted-foreground",
};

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

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString() : iso;
}

function Chip({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${className || "bg-muted text-muted-foreground"}`}>{children}</span>;
}

function StatusDot({ tone, label, title }: { tone: HealthTone; label: string; title?: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${TONE_TEXT[tone]}`} title={title}>
      <span className={`size-1.5 rounded-full ${TONE_BG[tone]}`} aria-hidden="true" />
      {label}
    </span>
  );
}

// The app's own record of what tasks used on this connection — useful numbers even when the
// subscription usage check is unavailable.
function LocalUsageLines({ usage }: { usage: LocalProviderUsage }) {
  return (
    <div
      className="flex flex-col gap-0.5 text-xs"
      title="Tokens and estimated cost of tasks run through this connection, as recorded by this app. Approximate: a task counts towards a window if it was last active in it."
    >
      <span className="font-medium text-muted-foreground">Used by tasks here</span>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <span className="text-muted-foreground">Last 5 hours</span>
        <span className="tabular-nums">{localTotalsLabel(usage.fiveHour)}</span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <span className="text-muted-foreground">Last 7 days</span>
        <span className="tabular-nums">{localTotalsLabel(usage.sevenDay)}</span>
      </div>
    </div>
  );
}

// Usage credits ("extra usage") keep a subscription working past 100% of its plan windows,
// so a spent window with credits left isn't "out of tokens".
function ExtraUsageLine({ extra }: { extra: OAuthExtraUsage }) {
  if (extra.is_enabled !== true) return null;
  const exponent = extra.decimal_places ?? 2;
  const money = (minor?: number | null) =>
    typeof minor === "number"
      ? new Intl.NumberFormat(undefined, { style: "currency", currency: extra.currency || "USD", minimumFractionDigits: exponent }).format(minor / 10 ** exponent)
      : null;
  const used = money(extra.used_credits);
  const limit = money(extra.monthly_limit);
  const spent = extra.spend_limit_reached === true;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs">
      <span className="font-medium text-muted-foreground">Usage credits</span>
      <span className={`tabular-nums ${spent ? "text-status-bad" : "text-status-ok"}`}>
        {spent ? "spend limit reached" : used && limit ? `${used} of ${limit} used — covers plan limits` : "enabled — covers plan limits"}
      </span>
    </div>
  );
}

function usageLevel(w: OAuthUsageWindow): { pct: number; tone: HealthTone } {
  const pct = Math.min(100, Math.max(0, w.utilization));
  return { pct, tone: pct >= 90 ? "bad" : pct >= 60 ? "warn" : "ok" };
}

// The window's figure on the collapsed Usage header, so a nearly full window shows without opening it.
function UsageGlance({ label, window: w }: { label: string; window: OAuthUsageWindow }) {
  const { pct, tone } = usageLevel(w);
  return (
    <span className="text-muted-foreground">
      {label} <span className={`font-semibold tabular-nums ${TONE_TEXT[tone]}`}>{Math.round(pct)}%</span>
    </span>
  );
}

function UsageBar({ label, window: w }: { label: string; window: OAuthUsageWindow }) {
  const { pct, tone } = usageLevel(w);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-muted-foreground">{label}</span>
        <span className={`font-semibold tabular-nums ${TONE_TEXT[tone]}`}>{pct.toFixed(1)}%</span>
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
      >
        <div className={`h-full rounded-full ${TONE_BG[tone]}`} style={{ width: `${pct}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">{formatReset(w.resets_at)}</p>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function ModelsList({ providerId }: { providerId: string }) {
  const [state, setState] = useState<{ status: "idle" | "loading" | "error" } | { status: "done"; models: { id: string; label: string }[] }>({ status: "idle" });
  async function load() {
    setState({ status: "loading" });
    try {
      const res = await fetch(`/api/providers/${providerId}/models`);
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { models?: { id: string; label: string }[] };
      setState({ status: "done", models: data.models ?? [] });
    } catch {
      setState({ status: "error" });
    }
  }
  if (state.status === "done") {
    return state.models.length === 0 ? (
      <p className="text-xs text-muted-foreground">No models reported.</p>
    ) : (
      <ul className="flex flex-wrap gap-1.5" aria-label="Available models">
        {state.models.map((m) => (
          <li key={m.id}><code className="break-all rounded bg-muted px-1.5 py-0.5 text-xs">{m.id}</code></li>
        ))}
      </ul>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={state.status === "loading"} onClick={() => void load()}>
        {state.status === "loading" ? "Loading models…" : "Show available models"}
      </Button>
      {state.status === "error" && <span className="text-xs text-status-bad">Couldn&apos;t load the model list.</span>}
    </div>
  );
}

export function ProviderHealthCard({ row, now = new Date() }: { row: ProviderHealthRow; now?: Date }) {
  const s = row.status;
  const health = rowHealth(row);
  const typeLabel = PROVIDER_TYPE_LABELS[row.type] ?? row.type;
  const exhaustedSkip = !!s && !s.healthy && s.usageExhausted === true && s.livenessStatus === "skipped";
  const freshness = s && s.providerType === "cli"
    ? describeUsageFreshness({
        hasMetrics: !!s.usageMetrics,
        usageMetricsAt: s.usageMetricsAt ?? (s.usageMetrics ? s.checkedAt : null),
        usageRateLimited: s.usageRateLimited,
        usageNextRefreshAt: s.usageNextRefreshAt,
      })
    : null;
  // The earliest window that's full, if the subscription is out of tokens: when it comes back.
  const exhaustedReset = s?.usageExhausted && s.usageMetrics
    ? [s.usageMetrics.five_hour, s.usageMetrics.seven_day].filter((w) => w.utilization >= 100).map((w) => w.resets_at).sort()[0]
    : undefined;
  const hasUsage = !!(s?.usageMetrics || s?.usageRateLimited || row.localUsage);
  const hasTiers = row.tiers.some((t) => t.model);

  return (
    <article
      className={`flex min-w-0 flex-col gap-4 rounded-xl border border-border bg-card p-4 text-card-foreground ${row.isEnabled ? "" : "opacity-80"}`}
      data-testid="provider-health-card"
      aria-labelledby={`ph-${row.id}`}
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 id={`ph-${row.id}`} className="min-w-0 break-words text-base font-semibold">{row.name}</h2>
          <Chip>{typeLabel}</Chip>
          {row.isDefault && <Chip className="bg-primary/10 text-primary">Default</Chip>}
          <Chip className={row.isEnabled ? "bg-status-ok/10 text-status-ok" : "bg-muted text-muted-foreground"}>
            {row.isEnabled ? "Enabled" : "Disabled"}
          </Chip>
        </div>
        <span className={`inline-flex items-center gap-1.5 text-sm font-semibold ${TONE_TEXT[health.tone]}`} data-testid="provider-health-status">
          <span className={`size-2 rounded-full ${TONE_BG[health.tone]}`} aria-hidden="true" />
          {health.label}
        </span>
      </header>

      {row.rateLimitedUntil && (
        <div className="flex items-start gap-2 rounded-lg border border-status-needs/30 bg-status-needs/10 px-3 py-2 text-sm" role="status">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-needs" aria-hidden="true" />
          <span>
            Rate-limited right now — tasks won&apos;t use this connection until {when(row.rateLimitedUntil)} ({formatReset(row.rateLimitedUntil, now, "lifts")}).
          </span>
        </div>
      )}
      {!row.rateLimitedUntil && exhaustedReset && (
        <div className="flex items-start gap-2 rounded-lg border border-status-needs/30 bg-status-needs/10 px-3 py-2 text-sm" role="status">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-needs" aria-hidden="true" />
          <span>Usage limit reached — {formatReset(exhaustedReset, now)}.</span>
        </div>
      )}

      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <Section title="Status">
          {!s ? (
            <p className="text-sm text-muted-foreground">
              {row.isEnabled ? "Not covered by a health check yet — run a check." : "Disabled connections of this type aren't health-checked."}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-0.5">
                <StatusDot tone={s.authStatus === "ok" ? "ok" : "bad"} label={s.authStatus === "ok" ? "Auth OK" : s.authStatus === "missing" ? "Not signed in" : "Auth failed"} />
              </div>
              {s.livenessStatus === "skipped" ? (
                <p className={`text-xs ${s.usageExhausted || exhaustedSkip ? "text-status-needs" : "text-muted-foreground"}`}>
                  Liveness: {s.livenessSkipReason ?? "check skipped"}
                </p>
              ) : (
                <div className="flex flex-col gap-0.5">
                  <StatusDot tone={s.livenessStatus === "ok" ? "ok" : "bad"} label={s.livenessStatus === "ok" ? "Liveness OK" : "Liveness failed"} />
                  {s.livenessWarning && <p className="text-xs text-status-needs">{s.livenessWarning}</p>}
                </div>
              )}
              <p className="text-xs text-muted-foreground">Checked {when(s.checkedAt)}</p>
            </div>
          )}
        </Section>

        <Section title="Models">
          <div className="flex flex-col gap-2 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
              <span className="text-xs text-muted-foreground">Default model</span>
              <code className="break-all text-xs">{row.defaultModel ?? "provider default"}</code>
            </div>
            {hasTiers ? (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs" aria-label="Tier mapping">
                {row.tiers.map((t) => (
                  <div key={t.tier} className="contents">
                    <dt className="text-muted-foreground">{MODEL_TIER_LABELS[t.tier]}</dt>
                    <dd className="break-all text-right font-mono">{t.model ?? "—"}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="text-xs text-muted-foreground">No tier mapping — team stages use the default model.</p>
            )}
            {row.tierSource === "built-in" && <p className="text-xs text-muted-foreground">Built-in tier suggestion.</p>}
            <ModelsList providerId={row.id} />
          </div>
        </Section>
      </div>

      {hasUsage && (
        <details className="group min-w-0" data-testid="provider-usage">
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 rounded text-xs [&::-webkit-details-marker]:hidden">
            <span className="inline-flex items-center gap-1">
              <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
              <h3 className="font-semibold uppercase tracking-wide text-muted-foreground">Usage</h3>
            </span>
            {s?.usageMetrics && (
              <span className="ml-auto inline-flex gap-3 group-open:hidden">
                <UsageGlance label="5-hour" window={s.usageMetrics.five_hour} />
                <UsageGlance label="7-day" window={s.usageMetrics.seven_day} />
              </span>
            )}
          </summary>
          <div className="mt-2 flex flex-col gap-3">
            {freshness && <p className={`text-xs ${freshness.tone === "warn" ? "text-status-needs" : "text-muted-foreground"}`}>{freshness.text}</p>}
            {s?.usageMetrics && (
              <div className="grid gap-3 sm:grid-cols-2">
                <UsageBar label="5-hour window" window={s.usageMetrics.five_hour} />
                <UsageBar label="7-day window" window={s.usageMetrics.seven_day} />
              </div>
            )}
            {s?.usageMetrics?.extra_usage && <ExtraUsageLine extra={s.usageMetrics.extra_usage} />}
            {row.localUsage && <LocalUsageLines usage={row.localUsage} />}
          </div>
        </details>
      )}

      <Section title="Recent errors">
        {row.errors.length === 0 ? (
          <p className="text-xs text-muted-foreground">No recent errors.</p>
        ) : (
          <ul className="flex flex-col gap-2" data-testid="provider-errors">
            {row.errors.map((e, i) => (
              <li key={`${e.at}-${i}`} className="flex min-w-0 flex-col gap-0.5 border-l-2 border-status-bad/60 pl-2 text-xs">
                <span className="flex flex-wrap gap-x-2">
                  <span className="font-medium text-status-bad">{e.label}</span>
                  <time dateTime={e.at} className="text-muted-foreground">{when(e.at)}</time>
                </span>
                {e.href ? (
                  <Link href={e.href} className="break-words underline-offset-2 hover:underline">{e.message}</Link>
                ) : (
                  <span className="break-words">{e.message}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <footer className="flex flex-wrap gap-2 border-t border-border pt-3">
        <Link
          href={`/settings/ai#provider-${row.id}`}
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground touch:min-h-10"
        >
          <Settings2 className="size-3.5" aria-hidden="true" />
          Provider settings
        </Link>
      </footer>
    </article>
  );
}
