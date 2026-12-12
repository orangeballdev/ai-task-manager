"use client";

import { useState } from "react";
import { CheckCircle2, Loader2, PlugZap, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ConnectionTestResult } from "@/lib/provider-connection-test";

/**
 * "Test connection" for an API-key provider (Anthropic API / OpenAI-compatible). Sends the
 * form's current, unsaved values to POST /api/providers/test, so it works before the
 * provider is added. `providerId` (when editing) lets an unchanged, masked key fall back
 * to the stored one.
 */
export function ProviderConnectionTest({
  type,
  baseUrl,
  apiKey,
  model,
  providerId,
}: {
  type: "api" | "openai";
  baseUrl: string;
  /** The typed key, or "***" when the stored key is kept unchanged. */
  apiKey: string;
  model: string;
  providerId?: string;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConnectionTestResult | null>(null);
  // The values the shown result is for; editing a field afterwards marks it as stale.
  const current = JSON.stringify([type, baseUrl, apiKey, model]);
  const [testedFor, setTestedFor] = useState<string | null>(null);

  async function run() {
    setTesting(true);
    setResult(null);
    try {
      const res = await fetch("/api/providers/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, baseUrl, apiKey, model, providerId }),
      });
      const data = await res.json().catch(() => null) as (ConnectionTestResult & { error?: string }) | null;
      if (!res.ok || !data) {
        setResult({ ok: false, message: data?.error || `Test failed (HTTP ${res.status})` });
      } else {
        setResult(data);
      }
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : "Test failed" });
    } finally {
      setTestedFor(current);
      setTesting(false);
    }
  }

  const stale = result && testedFor !== current;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={run} disabled={testing}>
          {testing ? <Loader2 className="size-4 animate-spin" /> : <PlugZap className="size-4" />}
          {testing ? "Testing…" : "Test connection"}
        </Button>
        <span className="text-xs text-muted-foreground">Checks the URL and API key above without saving. Lists models, no tokens used.</span>
      </div>
      {result && (
        <div
          role="status"
          className={`rounded-md border px-3 py-2 text-sm ${result.ok ? "border-emerald-500/40 bg-emerald-500/10" : "border-destructive/40 bg-destructive/10"} ${stale ? "opacity-60" : ""}`}
        >
          <div className="flex items-start gap-2">
            {result.ok
              ? <CheckCircle2 className="size-4 mt-0.5 shrink-0 text-emerald-500" />
              : <XCircle className="size-4 mt-0.5 shrink-0 text-destructive" />}
            <div className="flex flex-col gap-1 min-w-0">
              <span className="font-medium">{result.message}</span>
              {result.detail && <span className="text-xs text-muted-foreground break-words">{result.detail}</span>}
              {result.url && <span className="text-xs text-muted-foreground font-mono break-all">{result.url}</span>}
              {result.models && result.models.length > 0 && (
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer">Models listed{result.models.length >= 50 ? " (first 50)" : ""}</summary>
                  <span className="font-mono break-words">{result.models.join(", ")}</span>
                </details>
              )}
              {stale && <span className="text-xs text-muted-foreground">The fields changed since this test. Run it again to check the new values.</span>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
