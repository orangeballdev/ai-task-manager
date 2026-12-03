"use client";

// Files → Agent tools: everything agents get on every task — plugin downloads (FFmpeg,
// speech-to-text models, motion graphics, …), the packages/files approved from agents' tool
// requests (approved on the task page) and the Library (Settings → Library: files the user
// uploaded and ones agents saved for later tasks, e.g. a voice clone) — shown as a plain file
// grid, like any other folder: name, size, what it's for on hover, and Remove. They live in
// the workers' tools dir and the library folder, not in Files' own storage. Data:
// GET /api/agent-tools (see src/lib/file-tree.ts).
//
// Files behave like files anywhere else in Files: double-click (tap on touch) opens a preview
// that plays audio/video and shows images/text (AgentFilePreview), and right-click opens the
// same kind of context menu — Open, Download, Copy path, Remove.
import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Clapperboard, Copy, Download, Eye, Loader2, Mic, Package, RefreshCw, Settings2, Speech, SquareTerminal, Trash2 } from "lucide-react";
import Link from "next/link";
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
import { AgentFilePreview, type AgentFilePreviewTarget } from "@/components/AgentFilePreview";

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
  /** Absolute path agents use (file entries only). */
  path: string | null;
}

interface LibraryRow {
  id: string;
  name: string;
  description: string;
  size: number;
  /** Absolute path agents use. */
  path: string;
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
  /** Set for single files (Library files, downloaded files): what Open/Download use. */
  file: AgentFilePreviewTarget | null;
  /** Absolute path on the workers, for "Copy path". */
  path: string | null;
  /** Where the item is managed (context menu link). */
  manage: { href: string; label: string } | null;
}

interface ContextMenuState {
  x: number;
  y: number;
  tile: Tile;
}

export function AgentToolsPanel() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [preview, setPreview] = useState<AgentFilePreviewTarget | null>(null);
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

  // Close the context menu on any click elsewhere, Escape, scroll or resize — like FolderBrowser.
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [contextMenu]);

  // A click on empty space clears the selection, like the rest of Files.
  useEffect(() => {
    if (!selectedKey) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest("[data-file-tile], [role=dialog]")) setSelectedKey(null);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [selectedKey]);

  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      toast.success("Path copied");
    } catch {
      toast.error("Couldn't copy to the clipboard");
    }
  }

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
      file: null,
      path: null,
      manage: { href: "/settings/plugins", label: "Manage in Settings → Plugins" },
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
      // Only a downloaded file is something to open; pip/npm packages aren't single files.
      file: p.kind === "file" && p.status === "installed"
        ? { name: p.name, url: `/api/agent-tools/packages/${encodeURIComponent(p.id)}/download`, size: p.sizeBytes, description: p.reason }
        : null,
      path: p.path,
      manage: p.taskId ? { href: `/tasks/${p.taskId}`, label: "Open the task that asked for it" } : null,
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
      file: { name: f.name, url: `/api/library/${encodeURIComponent(f.id)}/download`, size: f.size, description: f.description || null },
      path: f.path,
      manage: { href: "/settings/library", label: "Manage in Settings → Library" },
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
    (t.onRemove || t.file) && (
      <div className={cn("absolute items-center gap-0.5", position, isMobile ? "flex" : "hidden group-hover:flex")}>
        {t.file && (
          <a
            href={t.file.url}
            download={t.file.name}
            onClick={(e) => e.stopPropagation()}
            className="p-1 rounded bg-card/70 backdrop-blur-sm sm:bg-transparent hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
            title="Download"
            aria-label={`Download ${t.name}`}
          >
            <Download className="size-3" />
          </a>
        )}
        {t.onRemove && (
          <button
            type="button"
            className="p-1 rounded bg-card/70 backdrop-blur-sm sm:bg-transparent hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
            title="Remove"
            aria-label={`Remove ${t.name}`}
            disabled={removing !== null && t.key.endsWith(removing)}
            onClick={(e) => { e.stopPropagation(); t.onRemove?.(); }}
          >
            <Trash2 className="size-3" />
          </button>
        )}
      </div>
    );

  // Like the rest of Files: a click selects, a double-click opens; on touch a tap opens.
  const tileHandlers = (t: Tile) => ({
    onClick: (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest("button, a")) return;
      if (isMobile) {
        if (t.file) setPreview(t.file);
        return;
      }
      setSelectedKey(t.key);
    },
    onDoubleClick: (e: React.MouseEvent) => {
      if (isMobile || (e.target as HTMLElement).closest("button, a")) return;
      if (t.file) setPreview(t.file);
    },
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      setSelectedKey(t.key);
      // Keep the menu on screen near the right/bottom edges.
      const x = Math.min(e.clientX, window.innerWidth - 240);
      const y = Math.min(e.clientY, window.innerHeight - 220);
      setContextMenu({ x: Math.max(0, x), y: Math.max(0, y), tile: t });
    },
  });

  const menuItem = "w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left cursor-pointer";

  return (
    <>
    <FileEntriesView view={view} sort={null} compact={isMobile} modifiedLabel="Status">
      {tiles.map((t) =>
        view === "list" ? (
          <div
            key={t.key}
            title={t.title}
            data-file-tile
            {...tileHandlers(t)}
            className={cn(
              fileListGrid(isMobile),
              "group relative items-center gap-3 rounded-md pl-7 py-1.5 border border-transparent select-none",
              selectedKey === t.key ? "bg-blue-500/20" : "even:bg-muted/20 hover:bg-muted/50",
              t.file ? "cursor-pointer" : "cursor-default",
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
            data-file-tile
            {...tileHandlers(t)}
            className={cn(
              "group relative flex flex-col items-center gap-1.5 sm:gap-2 p-2 sm:p-3 rounded-xl border border-transparent transition-all hover:border-border hover:bg-muted/50 select-none",
              selectedKey === t.key && "border-blue-400/60 bg-blue-500/15 hover:border-blue-400/70 hover:bg-blue-500/20",
              t.file ? "cursor-pointer" : "cursor-default",
            )}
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

    {contextMenu && (
      <div
        className="fixed z-50 bg-card border border-border rounded-lg shadow-lg py-1 min-w-36 text-sm"
        style={{ top: contextMenu.y, left: contextMenu.x }}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        {contextMenu.tile.file && (
          <button
            type="button"
            className={menuItem}
            onClick={() => { setPreview(contextMenu.tile.file); setContextMenu(null); }}
          >
            <Eye className="size-3.5" />
            Open
          </button>
        )}
        {contextMenu.tile.file && (
          <a
            href={contextMenu.tile.file.url}
            download={contextMenu.tile.file.name}
            className={menuItem}
            onClick={() => setContextMenu(null)}
          >
            <Download className="size-3.5" />
            Download
          </a>
        )}
        {contextMenu.tile.path && (
          <button
            type="button"
            className={menuItem}
            onClick={() => { void copyPath(contextMenu.tile.path!); setContextMenu(null); }}
          >
            <Copy className="size-3.5" />
            Copy path
          </button>
        )}
        {contextMenu.tile.manage && (
          <Link href={contextMenu.tile.manage.href} className={menuItem} onClick={() => setContextMenu(null)}>
            <Settings2 className="size-3.5" />
            {contextMenu.tile.manage.label}
          </Link>
        )}
        {contextMenu.tile.onRemove && (
          <button
            type="button"
            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-destructive/10 text-destructive transition-colors text-left"
            onClick={() => { const remove = contextMenu.tile.onRemove; setContextMenu(null); remove?.(); }}
          >
            <Trash2 className="size-3.5" />
            Remove
          </button>
        )}
        {!contextMenu.tile.file && !contextMenu.tile.path && !contextMenu.tile.manage && !contextMenu.tile.onRemove && (
          <div className="px-3 py-2 text-xs text-muted-foreground">No actions — installed on the worker itself</div>
        )}
      </div>
    )}

    <AgentFilePreview file={preview} onClose={() => setPreview(null)} />
    </>
  );
}
