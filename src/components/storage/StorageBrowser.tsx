"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Folder, File as FileIcon, ChevronRight, X, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { formatBytes, type RemoteInputSpec } from "@/lib/storage";

export interface StorageBrowserConnection {
  id: string;
  name: string;
  bucket: string;
  defaultPrefix: string | null;
  isEnabled?: boolean;
}

interface BrowseResult {
  prefixes: string[];
  objects: { key: string; size: number; lastModified: string | null; etag: string | null }[];
  nextToken: string | null;
}

interface StorageBrowserProps {
  connections: StorageBrowserConnection[];
  value: RemoteInputSpec[];
  onChange: (v: RemoteInputSpec[]) => void;
  /** Leave the "Selected inputs" list to the caller (the task form's Files area lists them). */
  hideSelected?: boolean;
}

export function describeEntry(entry: RemoteInputSpec, connections: StorageBrowserConnection[]): string {
  const name = connections.find((c) => c.id === entry.connectionId)?.name ?? entry.connectionId;
  if (entry.prefix !== undefined) return `${name}: ${entry.prefix || "(entire bucket)"}`;
  return `${name}: ${entry.keys?.length ?? 0} file(s)`;
}

export function StorageBrowser({ connections, value, onChange, hideSelected }: StorageBrowserProps) {
  const [connectionId, setConnectionId] = useState(connections[0]?.id ?? "");
  const [prefix, setPrefix] = useState("");
  const [result, setResult] = useState<BrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  // Selection and listing are reset by the handlers that change the connection or prefix
  // (resetListing), so this effect only fetches.
  useEffect(() => {
    if (!connectionId) return;
    void load(connectionId, prefix, undefined);
  }, [connectionId, prefix]);

  function resetListing() {
    setSelectedKeys(new Set());
    setResult(null);
  }

  async function load(connId: string, pfx: string, token: string | undefined) {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (pfx) params.set("prefix", pfx);
      if (token) params.set("token", token);
      const res = await fetch(`/api/storage-connections/${connId}/browse?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to browse bucket");
      setResult((prev) => (token && prev ? { ...data, prefixes: [...prev.prefixes, ...data.prefixes], objects: [...prev.objects, ...data.objects] } : data));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to browse bucket");
    } finally {
      setLoading(false);
    }
  }

  function navigateTo(pfx: string) {
    resetListing();
    setPrefix(pfx);
  }

  const crumbs: { label: string; prefix: string }[] = [{ label: "root", prefix: "" }];
  if (prefix) {
    const parts = prefix.replace(/\/$/, "").split("/");
    let acc = "";
    for (const part of parts) {
      acc += `${part}/`;
      crumbs.push({ label: part, prefix: acc });
    }
  }

  function toggleKey(key: string) {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function addSelectedFiles() {
    if (selectedKeys.size === 0) return;
    onChange([...value, { connectionId, keys: Array.from(selectedKeys) }]);
    setSelectedKeys(new Set());
    toast.success(`Added ${selectedKeys.size} file(s)`);
  }

  function useWholeFolder() {
    onChange([...value, { connectionId, prefix }]);
    toast.success(prefix ? `Added folder "${prefix}"` : "Added the entire bucket");
  }

  function removeEntry(i: number) {
    onChange(value.filter((_, idx) => idx !== i));
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <Select value={connectionId} onValueChange={(v) => { if (v) { resetListing(); setConnectionId(v); setPrefix(""); } }}>
          <SelectTrigger><SelectValue>{connections.find((c) => c.id === connectionId)?.name ?? "Select a connection"}</SelectValue></SelectTrigger>
          <SelectContent>
            {connections.map((c) => (
              <SelectItem key={c.id} value={c.id}>{c.name} ({c.bucket})</SelectItem>
            ))}
          </SelectContent>
        </Select>

        {connectionId && (
          <div className="flex items-center gap-1 text-xs text-muted-foreground flex-wrap">
            {crumbs.map((c, i) => (
              <span key={c.prefix} className="flex items-center gap-1">
                {i > 0 && <ChevronRight className="size-3" />}
                <button type="button" className="hover:text-foreground hover:underline break-all touch:min-h-10 touch:px-1" onClick={() => navigateTo(c.prefix)}>
                  {c.label}
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {connectionId && (
        <div className="rounded-md border border-border max-h-64 overflow-y-auto">
          {loading && !result ? (
            <div className="flex items-center justify-center py-6 text-muted-foreground"><Loader2 className="size-4 animate-spin" /></div>
          ) : !result || (result.prefixes.length === 0 && result.objects.length === 0) ? (
            <p className="text-sm text-muted-foreground px-3 py-4">No objects here.</p>
          ) : (
            <div className="flex flex-col divide-y divide-border">
              {result.prefixes.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => navigateTo(p)}
                  className="flex items-center gap-2 px-3 py-2 touch:py-3 text-sm text-left hover:bg-muted/50"
                >
                  <Folder className="size-4 text-muted-foreground shrink-0" />
                  <span className="truncate">{p.replace(prefix, "").replace(/\/$/, "")}</span>
                </button>
              ))}
              {result.objects.map((o) => (
                <label key={o.key} className="flex items-center gap-2 px-3 py-2 text-sm hover:bg-muted/50 cursor-pointer">
                  <input type="checkbox" checked={selectedKeys.has(o.key)} onChange={() => toggleKey(o.key)} />
                  <FileIcon className="size-4 text-muted-foreground shrink-0" />
                  <span className="truncate flex-1">{o.key.replace(prefix, "")}</span>
                  <span className="text-xs text-muted-foreground shrink-0">{formatBytes(o.size)}</span>
                </label>
              ))}
            </div>
          )}
          {result?.nextToken && (
            <div className="px-3 py-2 border-t border-border">
              <Button variant="ghost" size="sm" disabled={loading} onClick={() => load(connectionId, prefix, result.nextToken!)}>
                {loading ? <Loader2 className="size-3 animate-spin" /> : null} Load more
              </Button>
            </div>
          )}
        </div>
      )}

      {connectionId && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={addSelectedFiles} disabled={selectedKeys.size === 0}>
            Add {selectedKeys.size > 0 ? selectedKeys.size : ""} selected file(s)
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={useWholeFolder}>
            Use this whole folder
          </Button>
        </div>
      )}

      {!hideSelected && value.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">Selected inputs</span>
          {value.map((entry, i) => (
            <div key={i} className="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-xs">
              <span className="truncate touch:whitespace-normal touch:break-all font-mono">{describeEntry(entry, connections)}</span>
              <button type="button" onClick={() => removeEntry(i)} aria-label="Remove" className="relative touch:before:absolute touch:before:-inset-3 touch:before:content-[''] shrink-0">
                <X className="size-3.5 text-muted-foreground hover:text-destructive" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
