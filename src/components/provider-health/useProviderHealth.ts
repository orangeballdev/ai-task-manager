"use client";
// Provider health for the shell's "You" menu: reads the health cache (GET /api/providers/health)
// and keeps the periodic health checks running at the configured interval while the app is
// open. Mounted once, by AppShell. Returns null while health checks are off (or not read yet),
// otherwise the overall summary (tone + title) the menu item and the "You" dot show.
import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { healthSummary, type ProviderHealthPayload } from "@/lib/provider-health-view";
import type { YouMenuHealth } from "@/lib/you-menu";

export function useProviderHealth(): YouMenuHealth | null {
  const [settings, setSettings] = useState<ProviderHealthPayload | null>(null);
  const pathname = usePathname();
  const lastRead = useRef(0);

  // Re-read on navigation (at most once a minute) so the colour follows what the health page
  // shows. GET only reads the cache (the server refreshes stale usage figures in the background).
  useEffect(() => {
    if (Date.now() - lastRead.current < 60_000) return;
    lastRead.current = Date.now();
    // No cancellation: a read that was started is always applied (the throttle would otherwise
    // skip the next one), and the shell lives as long as the app.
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
  const { tone, title } = healthSummary(settings.cache?.results ?? []);
  return { tone, title };
}
