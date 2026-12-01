"use client";

// Files → Agent tools: everything agents get on every task — plugin downloads (FFmpeg,
// speech-to-text models, motion graphics, …), the packages/files approved from agents' tool
// requests (approved on the task page) and the Library (Settings → Library: files the user
// uploaded and ones agents saved for later tasks, e.g. a voice clone) — shown as a plain file
// grid, like any other folder: name, size, what it's for on hover, and Remove. They live in
// the workers' tools dir and the library folder, not in Files' own storage. Data:
// GET /api/agent-tools (see src/lib/file-tree.ts).
import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Clapperboard, Loader2, Mic, Package, RefreshCw, Speech, SquareTerminal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { confirm } from "@/components/ui/confirm-dialog";
import { formatBytes } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { getFileExt, getFileIcon, getFileKindLabel } from "@/lib/file-icons";
import { useIsMobile } from "@/hooks/useIsMobile";
import { MiddleTruncate } from "@/components/MiddleTruncate";
import { FileEntriesView, fileListGrid } from "@/components/FileViewParts";
import { useFilesViewMode } from "@/lib/use-layout-preferences";

/**
 * Plugin downloads are tools, not folders: FFmpeg is a command-line program, speech-to-text
 * listens, voiceover speaks, motion graphics renders video. Unknown ones get a package icon.
 */
const COMPONENT_ICONS: Record<string, { icon: typeof Package; color: string; kind: string }> = {
  ffmpeg: { icon: SquareTerminal, color: "text-slate-300", kind: "Command-line tool" },
  whisper: { icon: Mic, color: "text-rose-400", kind: "Speech-to-text model" },
  tts: { icon: Speech, color: "text-sky-400", kind: "Text-to-speech model" },
  hyperframes: { icon: Clapperboard, color: "text-violet-400", kind: "Motion graphics renderer" },
};
const DEFAULT_COMPONENT_ICON = { icon: Package, color: "text-muted-foreground", kind: "Plugin download" };

function componentIcon(id: string, size: string) {
  const { icon: Icon, color } = COMPONENT_ICONS[id] ?? DEFAULT_COMPONENT_ICON;
  return <Icon className={`${size} ${color} shrink-0`} />;
}

interface ComponentRow {
  id: string;
  pluginLabel: string;
  label: string;
  purpose: string;
  sizeNote: string;
  required: boolean;
  status: string;
  detail: string | null;
  installedOption: string | null;
  sizeBytes: number | null;
}

interface PackageRow {
  id: string;
  kind: "pip" | "npm" | "file";
  name: string;
  spec: string;
  reason: string | null;
  taskId: string | null;
  taskTitle: string | null;
  status: string;
  detail: string | null;
  sizeBytes: number | null;
}

interface LibraryRow {
  id: string;
  name: string;
  description: string;
  size: number;
  sourceTaskId: string | null;
  sourceTaskTitle: string | null;
}

interface Data {
  components: ComponentRow[];
  packages: PackageRow[];
  library: LibraryRow[];
  workersLive: number;
}

const BUSY = new Set(["installing", "queued", "removing"]);
const KIND_LABEL = { pip: "Python package", npm: "npm package", file: "File" } as const;

const STATUS_LABEL: Record<string, string> = {
  installing: "Downloading…",
  queued: "Queued",
  removing: "Removing…",
  failed: "Failed",
};

interface Tile {
  key: string;
  name: string;
  /** Icon at the given size class (tiles are large, list rows small). */
  icon: (size: string) => React.ReactNode;
  /** The list view's "Kind" column. */
  kind: string;
  size: string;
  status: string;
  /** Tooltip: what it is and what it's for. */
  title: string;
  onRemove: (() => void) | null;
}

export function AgentToolsPanel() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const isMobile = useIsMobile();
  const view = useFilesViewMode("icons");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/agent-tools");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData((await res.json()) as Data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the fetch resolves, not synchronously
  useEffect(() => { void load(); }, [load]);

  const busy = !!data && [...data.components, ...data.packages].some((r) => BUSY.has(r.status));
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [busy, load]);

  async function removeComponent(c: ComponentRow) {
    const ok = await confirm({
      title: `Remove ${c.label}?`,
      description: c.required
        ? `The ${c.pluginLabel} workload can't run tasks without it. You can download it again from Settings → Plugins.`
        : `Tasks won't be able to use it until it's downloaded again (Settings → Plugins, or when an agent asks for it).`,
      confirmLabel: "Remove",
      variant: "destructive",
    });
    if (!ok) return;
    setRemoving(c.id);
    try {
      const res = await fetch("/api/workloads", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ componentId: c.id, action: "remove" }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
      toast.success(`Removing ${c.label}`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoving(null);
    }
  }

  async function removePackage(p: PackageRow) {
    const ok = await confirm({
      title: `Remove ${p.name}?`,
      description: "Later tasks won't have it. An agent that needs it again will ask for it, and you can approve it then.",
      confirmLabel: "Remove",
      variant: "destructive",
    });
    if (!ok) return;
    setRemoving(p.id);
    try {
      const res = await fetch(`/api/agent-tools/packages/${encodeURIComponent(p.id)}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      toast.success(`Removing ${p.name}`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoving(null);
    }
  }

  async function removeLibraryFile(f: LibraryRow) {
    const ok = await confirm({
      title: `Remove ${f.name}?`,
      description: "It's deleted from the Library for good, and later tasks won't be given it.",
      confirmLabel: "Remove",
      variant: "destructive",
    });
    if (!ok) return;
    setRemoving(f.id);
    try {
      const res = await fetch(`/api/library/${encodeURIComponent(f.id)}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      toast.success(`Removed ${f.name}`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoving(null);
    }
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-40 gap-3 text-destructive">
        <AlertCircle className="size-8" />
        <p className="text-sm">{error}</p>
        <Button variant="outline" size="sm" onClick={() => void load()}>Retry</Button>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex items-center justify-center h-40 text-muted-foreground text-sm gap-2">
        <RefreshCw className="size-4 animate-spin" />
        Loading…
      </div>
    );
  }

  const tiles: Tile[] = [
    ...data.components.map((c): Tile => ({
      key: `c:${c.id}`,
      name: c.installedOption ? `${c.label} (${c.installedOption})` : c.label,
      icon: (size) => componentIcon(c.id, size),
      kind: (COMPONENT_ICONS[c.id] ?? DEFAULT_COMPONENT_ICON).kind,
      size: c.sizeBytes ? formatBytes(c.sizeBytes) : "",
      status: c.status,
      title: [`${c.label} · ${c.pluginLabel} download`, c.purpose, c.status === "failed" && c.detail ? `Failed: ${c.detail}` : null, c.status === "system" ? "Installed on the worker itself" : null]
        .filter(Boolean).join("\n"),
      onRemove: c.status === "system" || c.status === "removing" ? null : () => void removeComponent(c),
    })),
    ...data.packages.map((p): Tile => ({
      key: `p:${p.id}`,
      name: p.kind === "file" ? p.name : p.spec,
      icon: (size) => p.kind === "file"
        ? getFileIcon({ name: p.name, ext: getFileExt(p.name) }, size)
        : <Package className={`${size} text-amber-600 shrink-0`} />,
      kind: p.kind === "file" ? getFileKindLabel({ name: p.name }) : KIND_LABEL[p.kind],
      size: p.sizeBytes ? formatBytes(p.sizeBytes) : "",
      status: p.status,
      title: [`${KIND_LABEL[p.kind]}${p.kind === "file" ? ` · ${p.spec}` : ""}`, p.reason, p.taskTitle ? `Asked for by: ${p.taskTitle}` : null, p.status === "failed" && p.detail ? `Failed: ${p.detail}` : null]
        .filter(Boolean).join("\n"),
      onRemove: p.status === "removing" ? null : () => void removePackage(p),
    })),
    ...(data.library ?? []).map((f): Tile => ({
      key: `l:${f.id}`,
      name: f.name,
      icon: (size) => getFileIcon({ name: f.name, ext: getFileExt(f.name) }, size),
      kind: `Library · ${getFileKindLabel({ name: f.name })}`,
      size: formatBytes(f.size),
      status: "installed",
      title: [
        f.sourceTaskId ? `Library file · saved by ${f.sourceTaskTitle ? `task "${f.sourceTaskTitle}"` : "an agent"}` : "Library file",
        f.description || null,
        "Manage in Settings → Library",
      ].filter(Boolean).join("\n"),
      onRemove: () => void removeLibraryFile(f),
    })),
  ];

  if (tiles.length === 0) {
    return (
      <div className="flex items-center justify-center h-40 text-muted-foreground text-sm">
        Nothing downloaded yet.
      </div>
    );
  }

  const statusBadge = (t: Tile) =>
    BUSY.has(t.status) ? (
      <span className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center size-4 rounded-full bg-card border border-border">
        <Loader2 className="size-2.5 animate-spin" />
      </span>
    ) : t.status === "failed" ? (
      <span className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center size-4 rounded-full bg-card border border-border text-destructive">
        <AlertCircle className="size-2.5" />
      </span>
    ) : null;

  const removeButton = (t: Tile, position: string) =>
    t.onRemove && (
      <div className={cn("absolute items-center", position, isMobile ? "flex" : "hidden group-hover:flex")}>
        <button
          type="button"
          className="p-1 rounded bg-card/70 backdrop-blur-sm sm:bg-transparent hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
          title="Remove"
          aria-label={`Remove ${t.name}`}
          disabled={removing !== null && t.key.endsWith(removing)}
          onClick={t.onRemove}
        >
          <Trash2 className="size-3" />
        </button>
      </div>
    );

  return (
    <FileEntriesView view={view} sort={null} compact={isMobile} modifiedLabel="Status">
      {tiles.map((t) =>
        view === "list" ? (
          <div
            key={t.key}
            title={t.title}
            className={cn(
              fileListGrid(isMobile),
              "group relative items-center gap-3 rounded-md pl-7 py-1.5 even:bg-muted/20 hover:bg-muted/50 select-none cursor-default",
              isMobile ? "pr-[5.5rem]" : "pr-2",
            )}
          >
            <span className="flex items-center gap-2 min-w-0">
              <span className="relative shrink-0 flex items-center justify-center size-5">
                {t.icon("size-4")}
                {statusBadge(t)}
              </span>
              <MiddleTruncate text={t.name} className="text-sm text-foreground flex-1" />
            </span>
            {!isMobile && (
              <span className={cn("text-xs truncate", t.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
                {STATUS_LABEL[t.status] ?? (t.status === "system" ? "On the worker" : "Installed")}
              </span>
            )}
            <span className="text-xs text-muted-foreground text-right whitespace-nowrap tabular-nums">
              {t.size || "--"}
            </span>
            {!isMobile && <span className="text-xs text-muted-foreground truncate">{t.kind}</span>}
            {removeButton(t, "right-1.5 top-1/2 -translate-y-1/2 rounded-md bg-card/90 px-0.5")}
          </div>
        ) : (
          <div
            key={t.key}
            title={t.title}
            className="group relative flex flex-col items-center gap-1.5 sm:gap-2 p-2 sm:p-3 rounded-xl border border-transparent transition-all hover:border-border hover:bg-muted/50 select-none cursor-default"
          >
            <div className="relative w-12 h-12 sm:w-16 sm:h-16 flex items-center justify-center">
              <span className="drop-shadow-md">{t.icon("size-9 sm:size-12")}</span>
              {statusBadge(t)}
            </div>
            <MiddleTruncate text={t.name} lines={2} className="text-xs text-center text-foreground leading-tight w-full" />
            <span className={cn("text-[10px]", t.status === "failed" ? "text-destructive" : "text-muted-foreground/60")}>
              {STATUS_LABEL[t.status] ?? t.size}
            </span>
            {removeButton(t, "top-1 right-1 sm:top-1.5 sm:right-1.5")}
          </div>
        ),
      )}
    </FileEntriesView>
  );
}
