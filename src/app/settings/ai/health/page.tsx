"use client";
// Settings → Provider Health: the status of every AI provider connection on one page (it
// replaced the header's provider health modal). Reads the health cache on load and every
// minute while open; "Check now" re-runs the checks (POST ?force=1).
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { ProviderHealthView } from "@/components/provider-health/ProviderHealthView";
import {
  buildHealthRows,
  type ProviderHealthPayload,
  type ProviderListEntry,
} from "@/lib/provider-health-view";
import type { HealthCheckCache } from "@/lib/health-check";

/** How often the open page re-reads the (cheap, cached) health data. */
const AUTO_REFRESH_MS = 60_000;

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return (await res.json()) as T;
}

export default function ProviderHealthPage() {
  const [payload, setPayload] = useState<ProviderHealthPayload | null>(null);
  const [providers, setProviders] = useState<ProviderListEntry[]>([]);
  const [state, setState] = useState<"loading" | "error" | "ready">("loading");
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [now, setNow] = useState(() => new Date());

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setRefreshing(true);
    try {
      const [health, list] = await Promise.all([
        getJson<ProviderHealthPayload>("/api/providers/health"),
        getJson<ProviderListEntry[]>("/api/providers"),
      ]);
      setPayload(health);
      setProviders(list);
      setError(null);
      setState("ready");
    } catch (e) {
      // A failed background refresh keeps showing the last good data.
      setError(e instanceof Error ? e.message : String(e));
      setState((s) => (s === "ready" && quiet ? s : "error"));
    } finally {
      setNow(new Date());
      if (!quiet) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
    void load();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, AUTO_REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  const checkNow = useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch("/api/providers/health?force=1", { method: "POST" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `Health check failed (${res.status})`);
      }
      const cache = (await res.json()) as HealthCheckCache;
      setPayload((prev) => (prev ? { ...prev, cache } : prev));
      await load(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Health check failed");
    } finally {
      setChecking(false);
    }
  }, [load]);

  return (
    <ProviderHealthView
      state={state}
      error={error}
      rows={buildHealthRows(providers, payload, now)}
      checksEnabled={payload?.enabled ?? true}
      checkedAt={payload?.cache?.checkedAt ?? null}
      intervalMinutes={payload?.intervalMinutes}
      refreshing={refreshing}
      checking={checking}
      onRefresh={() => void load()}
      onCheckNow={() => void checkNow()}
      now={now}
    />
  );
}
