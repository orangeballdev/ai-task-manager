"use client";
// The header's provider health indicator: a stethoscope coloured by the overall result that
// links to the provider health page (it used to open a modal). It also keeps the periodic
// health checks running at the configured interval while the app is open, as before.
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Stethoscope } from "lucide-react";
import type { ProviderHealthStatus } from "@/lib/health-check";
import { PROVIDER_HEALTH_HREF, healthSummary, type ProviderHealthPayload } from "@/lib/provider-health-view";

const TONE: Record<string, string> = {
  unknown: "text-muted-foreground",
  ok: "text-status-ok",
  warn: "text-status-needs",
  bad: "text-status-bad",
};

/** The link itself — pure, so it renders in tests. */
export function ProviderHealthIndicatorLink({ results }: { results: ProviderHealthStatus[] }) {
  const summary = healthSummary(results);
  return (
    <Link
      href={PROVIDER_HEALTH_HREF}
      className="relative flex items-center justify-center rounded-md transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`Provider health: ${summary.title}`}
      title={summary.title}
      data-testid="provider-health-link"
      data-tone={summary.tone}
    >
      <Stethoscope size={20} className={TONE[summary.tone]} aria-hidden="true" />
      {summary.tone === "bad" && (
        <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-status-bad ring-2 ring-background" aria-hidden="true" />
      )}
    </Link>
  );
}

export function ProviderHealthLink() {
  const [settings, setSettings] = useState<ProviderHealthPayload | null>(null);
  const pathname = usePathname();
  const lastRead = useRef(0);

  // Re-read on navigation (at most once a minute) so the colour follows what the health page
  // shows. GET only reads the cache (the server refreshes stale usage figures in the background).
  useEffect(() => {
    if (Date.now() - lastRead.current < 60_000) return;
    lastRead.current = Date.now();
    // No cancellation: a read that was started is always applied (the throttle would otherwise
    // skip the next one), and this component lives as long as the app shell.
    fetch("/api/providers/health")
      .then((res) => (res.ok ? (res.json() as Promise<ProviderHealthPayload>) : null))
      .then((data) => { if (data) setSettings(data); })
      .catch(() => { lastRead.current = 0; /* non-critical; retry on the next navigation */ });
  }, [pathname]);

  // Periodic checks at the configured interval. Not forced, so with several tabs open only
  // one actually re-runs the checks; the rest get the cached results.
  const enabled = settings?.enabled;
  const intervalMinutes = settings?.intervalMinutes;
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => {
      fetch("/api/providers/health", { method: "POST" })
        .then((res) => (res.ok ? res.json() : null))
        .then((cache) => { if (cache) setSettings((prev) => (prev ? { ...prev, cache } : prev)); })
        .catch(() => {});
    }, (intervalMinutes || 60) * 60 * 1000);
    return () => clearInterval(id);
  }, [enabled, intervalMinutes]);

  if (!settings?.enabled) return null;
  return <ProviderHealthIndicatorLink results={settings.cache?.results ?? []} />;
}
