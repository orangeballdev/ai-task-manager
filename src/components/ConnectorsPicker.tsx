"use client";

/**
 * Per-task connectors (Advanced Options → Connectors): which of the user's connected
 * accounts (the Connectors & Vault page) the agent may use as tools for this task. Nothing is
 * enabled that isn't ticked here; write tools also need write access on the connector.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Label } from "@/components/ui/label";
import { TriangleAlert } from "lucide-react";
import { CONNECTOR_TYPES, type PublicConnector } from "@/lib/connectors/registry";

export interface ConnectorsPickerProps {
  value: string[];
  onChange: (next: string[]) => void;
}

export function ConnectorsPicker({ value, onChange }: ConnectorsPickerProps) {
  const [connected, setConnected] = useState<PublicConnector[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/connectors")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { connectors?: PublicConnector[] } | null) => { if (!cancelled) setConnected(d?.connectors ?? []); })
      .catch(() => { if (!cancelled) setConnected([]); });
    return () => { cancelled = true; };
  }, []);

  function toggle(id: string, on: boolean) {
    const next = new Set(value);
    if (on) next.add(id);
    else next.delete(id);
    onChange(CONNECTOR_TYPES.map((t) => t.id).filter((t) => next.has(t)));
  }

  return (
    <div>
      <Label>Connectors</Label>
      <p className="text-xs text-muted-foreground mt-0.5 mb-2">
        Connected accounts the agent may use for this task. Read-only unless write access is switched on in{" "}
        <Link href="/vault" className="underline">Connectors &amp; Vault</Link>. Every call is recorded in the task log.
      </p>
      <div className="flex flex-col gap-2">
        {CONNECTOR_TYPES.map((type) => {
          const c = connected?.find((x) => x.type === type.id);
          const checked = value.includes(type.id);
          const writes = c ? type.capabilities.filter((cap) => c.capabilities.includes(cap.id)).map((cap) => cap.label.toLowerCase()) : [];
          let status: React.ReactNode = null;
          if (connected === null) status = null;
          else if (!c) status = <span>not connected</span>;
          else if (c.status === "expired") status = <span className="text-amber-500">sign-in expired — reconnect</span>;
          else if (c.status === "error") status = <span className="text-amber-500">error — test it in Settings</span>;
          else status = <span>{c.accountLabel ? `${c.accountLabel} · ` : ""}{writes.length ? `write: ${writes.join(", ")}` : "read-only"}</span>;
          return (
            <label key={type.id} className="flex items-start gap-2.5 rounded-md border border-border px-3 py-2 cursor-pointer">
              <input
                type="checkbox"
                className="mt-1"
                checked={checked}
                onChange={(e) => toggle(type.id, e.target.checked)}
              />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{type.name}</div>
                <div className="text-xs text-muted-foreground">{type.description} {status && <>· {status}</>}</div>
                {checked && connected !== null && (!c || c.status !== "connected") && (
                  <p className="mt-1 flex items-center gap-1 text-xs text-amber-500">
                    <TriangleAlert className="size-3" />
                    Not usable yet —{" "}
                    <Link href="/vault" className="underline">connect it on the Connectors &amp; Vault page</Link>
                    , otherwise the agent is told it&apos;s unavailable.
                  </p>
                )}
              </div>
            </label>
          );
        })}
      </div>
    </div>
  );
}
