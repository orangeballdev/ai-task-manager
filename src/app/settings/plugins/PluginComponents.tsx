"use client";

// Settings → Plugins → a plugin's "Tools" list: each downloadable component (FFmpeg,
// speech-to-text, motion graphics, …) with its status on the workers and Download / Remove.
// Clicking only records the wish (PUT /api/workloads { componentId, action }); the workers
// do the downloading and report progress, which the page polls. See src/lib/plugin-components.ts.
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { confirm } from "@/components/ui/confirm-dialog";
import { formatBytes } from "@/lib/storage";
import type { ComponentView } from "@/lib/plugin-components";
import { AlertTriangle, CheckCircle2, Download, Loader2, Trash2 } from "lucide-react";

export type { ComponentView };

/** Statuses that mean a worker is (about to be) busy, so the page polls faster. */
export function isComponentBusy(c: ComponentView): boolean {
  return c.status === "installing" || c.status === "queued" || c.status === "removing";
}

export function isComponentPresent(c: ComponentView): boolean {
  return c.status === "installed" || c.status === "system";
}

export async function requestComponent(componentId: string, action: "install" | "remove", option?: string | null): Promise<boolean> {
  try {
    const res = await fetch("/api/workloads", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ componentId, action, ...(option ? { option } : {}) }),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(json.error || "Request failed");
    return true;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "Request failed");
    return false;
  }
}

function StatusLine({ c }: { c: ComponentView }) {
  switch (c.status) {
    case "installed":
      return (
        <span className="flex items-center gap-1 text-xs text-green-600">
          <CheckCircle2 className="size-3.5" /> Installed
          {c.detail && <span className="text-muted-foreground">· {c.detail}</span>}
          {c.sizeBytes !== null && <span className="text-muted-foreground">· {formatBytes(c.sizeBytes)} on disk</span>}
        </span>
      );
    case "system":
      return (
        <span className="flex items-center gap-1 text-xs text-green-600">
          <CheckCircle2 className="size-3.5" /> Found on the worker (installed outside the task manager)
        </span>
      );
    case "installing":
    case "queued":
    case "removing":
      return (
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
          <span className="truncate">
            {c.status === "removing" ? "Removing…" : c.detail ?? (c.status === "queued" ? "Waiting for a worker…" : "Downloading…")}
          </span>
        </span>
      );
    case "failed":
      return (
        <span className="flex items-start gap-1 text-xs text-destructive">
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          <span className="break-words">Download failed: {c.detail}</span>
        </span>
      );
    case "unsupported":
      return <span className="text-xs text-muted-foreground">{c.detail}</span>;
    default:
      return <span className="text-xs text-muted-foreground">Not installed</span>;
  }
}

function ComponentRow({ c, onChanged }: { c: ComponentView; onChanged: () => void }) {
  const [option, setOption] = useState<string | null>(c.desiredOption ?? c.installedOption ?? c.option?.default ?? null);
  const [busy, setBusy] = useState(false);
  const optionChoice = c.option?.choices.find((o) => o.value === option);

  async function act(action: "install" | "remove") {
    if (action === "remove" && c.status === "installed") {
      const ok = await confirm({
        title: `Remove ${c.label}?`,
        description: c.required
          ? `${c.label} is required: tasks of this plugin won't run until it's downloaded again.`
          : `Agents will be told it isn't installed and to ask you to download it again when a task needs it.`,
        confirmLabel: "Remove",
        variant: "destructive",
      });
      if (!ok) return;
    }
    setBusy(true);
    if (await requestComponent(c.id, action, action === "install" ? option : null)) onChanged();
    setBusy(false);
  }

  const busyNow = busy || isComponentBusy(c);
  const canDownload = c.status === "not-installed" || c.status === "failed";
  const optionChanged = c.status === "installed" && !!c.option && option !== c.installedOption;
  // Remove what we downloaded; cancel a request no worker has started on; dismiss a failure.
  const removeLabel = c.status === "installed" ? "Remove" : c.status === "queued" && c.wanted ? "Cancel" : c.status === "failed" && c.wanted ? "Dismiss" : null;

  return (
    <li className="flex flex-col gap-2 px-3 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{c.label}</span>
            {c.required ? <Badge variant="secondary">Required</Badge> : c.recommended ? <Badge variant="outline">Recommended</Badge> : null}
            <span className="text-xs text-muted-foreground">{c.sizeNote}</span>
          </div>
          <p className="text-xs text-muted-foreground">{c.purpose}</p>
          <StatusLine c={c} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canDownload && (
            <Button size="sm" variant={c.status === "failed" ? "outline" : "default"} disabled={busyNow} onClick={() => void act("install")}>
              <Download className="size-3.5" /> {c.status === "failed" ? "Retry" : "Download"}
            </Button>
          )}
          {optionChanged && (
            <Button size="sm" variant="outline" disabled={busyNow} onClick={() => void act("install")}>
              <Download className="size-3.5" /> {c.installedOptions.includes(option ?? "") ? "Switch" : "Download"} {option}
            </Button>
          )}
          {removeLabel && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("remove")} aria-label={`${removeLabel} ${c.label}`}>
              <Trash2 className="size-3.5" /> {removeLabel}
            </Button>
          )}
        </div>
      </div>
      {c.option && c.status !== "unsupported" && c.status !== "system" && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">{c.option.label}</span>
          <Select value={option ?? undefined} onValueChange={(v) => { if (v) setOption(v); }} disabled={busyNow}>
            <SelectTrigger className="h-8 w-72 max-w-full text-xs">
              <span className="flex-1 truncate text-left">
                {optionChoice ? `${optionChoice.label}${optionChoice.sizeNote ? ` (${optionChoice.sizeNote})` : ""}` : option}
              </span>
            </SelectTrigger>
            <SelectContent>
              {c.option.choices.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}{o.sizeNote ? ` (${o.sizeNote})` : ""}{c.installedOptions.includes(o.value) ? " · downloaded" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {c.option.help && <span className="w-full text-xs text-muted-foreground">{c.option.help}</span>}
        </div>
      )}
    </li>
  );
}

/** The plugin's tools, with "Download recommended" when some aren't there yet. */
export function PluginComponents({ components, onChanged }: { components: ComponentView[]; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const missingRecommended = components.filter((c) => (c.required || c.recommended) && c.status === "not-installed");

  async function downloadRecommended() {
    setBusy(true);
    for (const c of missingRecommended) {
      if (!(await requestComponent(c.id, "install", c.option?.default))) break;
    }
    setBusy(false);
    onChanged();
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <p className="text-sm font-medium">Tools</p>
          <p className="text-xs text-muted-foreground">
            Download only what your tasks need. The worker fetches them into its data volume, so they survive updates.
            Agents are told what&apos;s installed, and ask you to download anything else a task needs.
          </p>
        </div>
        {missingRecommended.length > 1 && (
          <Button size="sm" disabled={busy} onClick={() => void downloadRecommended()}>
            <Download className="size-3.5" /> Download recommended ({missingRecommended.length})
          </Button>
        )}
      </div>
      <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
        {components.map((c) => <ComponentRow key={c.id} c={c} onChanged={onChanged} />)}
      </ul>
    </div>
  );
}
