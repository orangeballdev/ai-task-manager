"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Folder,
  FolderOpen,
  Upload,
  FolderPlus,
  Trash2,
  Download,
  ChevronRight,
  Home,
  AlertCircle,
  RefreshCw,
  Search,
  X,
  PanelLeft,
  ListPlus,
  Shield,
  ShieldOff,
  Check,
  ChevronDown,
  FolderInput,
  Copy,
  Eye,
  Loader2,
  Settings2,
  Library,
  FolderDown,
  MoreHorizontal,
} from "lucide-react";
import { LibraryManager } from "@/components/LibraryManager";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { getFileIcon, getFileExt, getFileKindLabel } from "@/lib/file-icons";
import { MiddleTruncate } from "@/components/MiddleTruncate";
import { FileEntriesView, ViewModeToggle, fileListGrid } from "@/components/FileViewParts";
import { nextFileSort, parseFileSort, sortFileEntries, type FileSortKey } from "@/lib/file-sort";
import { setFilesSort, useFilesSortRaw, useFilesViewMode } from "@/lib/use-layout-preferences";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useIsTouch } from "@/hooks/useIsTouch";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { BodyPortal } from "@/components/ui/body-portal";
import { PointMenu } from "@/components/ui/point-menu";
import { AGENT_TOOL_STATUS_LABELS, agentToolIcon } from "@/components/agent-tool-icon";
import { AGENT_TOOLS_FOLDER_ID, AGENT_TOOL_BUSY_STATUSES, TASK_OUTPUTS_FOLDER_ID, VIRTUAL_FOLDER_REFUSAL, isVirtualFolderId, type AgentToolInfo } from "@/lib/file-tree";
import { confirm } from "@/components/ui/confirm-dialog";
import { formatBytes } from "@/lib/storage";
import { copyToClipboard } from "@/lib/clipboard";
import { uploadErrorOf, uploadInChunks } from "@/lib/chunked-upload-client";

interface FileEntry {
  id: string;
  name: string;
  isFolder: boolean;
  mimeType?: string | null;
  size?: number | null;
  taskId: string | null;
  task: { id: string; title: string } | null;
  /** A task's output folder; with no taskId, its task has been deleted. */
  taskOutput?: boolean;
  protected: boolean;
  updatedAt: string;
  /** When a user or agent last opened/used it (src/lib/file-access.ts); null = not recorded yet. */
  lastAccessedAt?: string | null;
  /** "user" | "agent" */
  lastAccessedBy?: string | null;
  /** "Task outputs" / "Agent tools" at the root: open-only (src/lib/file-tree.ts). */
  virtual?: boolean;
  /**
   * Set on Files → Agent tools items (plugin downloads, approved packages/files, Library files).
   * They come from the same /api/files endpoints and behave like files, but can only be opened,
   * downloaded and removed — not renamed, moved or protected.
   */
  agentTool?: AgentToolInfo;
}

/** Whether an entry has bytes to open/download: every normal file, and Agent tools files. */
function isOpenableFile(entry: FileEntry): boolean {
  return !entry.isFolder && !entry.virtual && (entry.agentTool ? entry.agentTool.openable : true);
}

function canDelete(entry: FileEntry): boolean {
  return !entry.virtual && (entry.agentTool ? entry.agentTool.removable : true);
}

interface FolderNode {
  id: string;
  name: string;
  children: FolderNode[];
}

interface Breadcrumb {
  id: string;
  name: string;
}

function formatSize(bytes?: number | null): string {
  if (bytes == null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Finder-style "Date Modified": "Today at 14:05", "Yesterday at 09:12", else "3 Nov 2026 at 10:00". */
function formatModified(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  if (d.getTime() >= startOfToday.getTime()) return `Today at ${time}`;
  if (d.getTime() >= startOfToday.getTime() - dayMs) return `Yesterday at ${time}`;
  const date = d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return `${date} at ${time}`;
}

function isImageFile(entry: FileEntry): boolean {
  return (entry.mimeType ?? "").startsWith("image/");
}

interface FolderTreeItemProps {
  node: FolderNode;
  currentFolder: string | null;
  onNavigate: (id: string) => void;
  dragOverFolder: string | null;
  onDragOver: (id: string) => void;
  onDragLeave: () => void;
  onDrop: (targetFolderId: string) => void;
  level?: number;
}

function FolderTreeItem({
  node,
  currentFolder,
  onNavigate,
  dragOverFolder,
  onDragOver,
  onDragLeave,
  onDrop,
  level = 0,
}: FolderTreeItemProps) {
  const [expanded, setExpanded] = useState(false);
  const isActive = currentFolder === node.id;
  const isDragOver = dragOverFolder === node.id;

  return (
    <div>
      <div
        className={cn(
          "flex items-center gap-1.5 px-2 py-1 touch:py-3 rounded-md cursor-pointer text-sm transition-colors group select-none",
          isActive
            ? "bg-primary/10 text-primary"
            : "text-muted-foreground hover:text-foreground hover:bg-muted",
          isDragOver && "bg-blue-500/20 text-blue-400 ring-1 ring-blue-400/40",
        )}
        style={{ paddingLeft: `${(level + 1) * 12}px` }}
        onClick={() => {
          onNavigate(node.id);
          if (node.children.length > 0) setExpanded((v) => !v);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onDragOver(node.id);
        }}
        onDragLeave={(e) => {
          e.stopPropagation();
          onDragLeave();
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onDrop(node.id);
        }}
      >
        {node.children.length > 0 ? (
          <ChevronRight
            className={cn(
              "size-3 shrink-0 transition-transform text-muted-foreground/60",
              expanded && "rotate-90",
            )}
          />
        ) : (
          <span className="size-3 shrink-0" />
        )}
        {expanded && node.children.length > 0 ? (
          <FolderOpen className="size-4 shrink-0 text-amber-400" />
        ) : (
          <Folder className="size-4 shrink-0 text-amber-400" />
        )}
        <MiddleTruncate text={node.name} className="flex-1" title={node.name} />
      </div>
      {expanded && node.children.length > 0 && (
        <div>
          {node.children.map((child) => (
            <FolderTreeItem
              key={child.id}
              node={child}
              currentFolder={currentFolder}
              onNavigate={onNavigate}
              dragOverFolder={dragOverFolder}
              onDragOver={onDragOver}
              onDragLeave={onDragLeave}
              onDrop={onDrop}
              level={level + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

async function fetchFolderListing(folderId: string | null): Promise<{ entries: FileEntry[]; breadcrumbs: Breadcrumb[] }> {
  const url = folderId ? `/api/files?parentId=${encodeURIComponent(folderId)}` : "/api/files";
  const res = await fetch(url);
  if (!res.ok) {
    const data = await res.json() as { error: string };
    throw new Error(data.error ?? "Failed to load files");
  }
  return await res.json() as { entries: FileEntry[]; breadcrumbs: Breadcrumb[] };
}

async function fetchFolderTree(folderId: string | null = null): Promise<FolderNode[]> {
  const url = folderId ? `/api/files?parentId=${encodeURIComponent(folderId)}` : "/api/files";
  const res = await fetch(url);
  if (!res.ok) return [];
  const data = await res.json() as { entries: FileEntry[] };
  const folders = data.entries.filter((f) => f.isFolder);
  const nodes: FolderNode[] = [];
  for (const folder of folders) {
    const children = await fetchFolderTree(folder.id);
    nodes.push({ id: folder.id, name: folder.name, children });
  }
  return nodes;
}

export function FolderBrowser({ initialFolderId = null, initialShowLibrary = false }: { initialFolderId?: string | null; initialShowLibrary?: boolean }) {
  const isMobile = useIsMobile();
  // Phones and tablets: a tap opens, and what a mouse gets on hover or right-click is always there.
  const isTouch = useIsTouch();
  // The list's date and kind columns take 35rem: on a tablet, next to the folders, that leaves
  // nothing for the name.
  const compactList = useMediaQuery("(max-width: 1099px)");
  // Icons or list (toolbar toggle, shared with Settings → Layout); Finder opens in icons.
  const viewMode = useFilesViewMode("icons");
  // Sort order, picked from the list view's column headers (null = the server's order).
  const sortRaw = useFilesSortRaw();
  const sort = parseFileSort(sortRaw);
  const toggleSort = (key: FileSortKey) => setFilesSort(nextFileSort(sort, key));
  const router = useRouter();
  const [currentFolder, setCurrentFolder] = useState<string | null>(initialFolderId);
  const [breadcrumbs, setBreadcrumbs] = useState<Breadcrumb[]>([]);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [folderTree, setFolderTree] = useState<FolderNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Sidebar visibility — closed by default on mobile (acts as an overlay
  // drawer), open by default on desktop. The user can toggle it on either
  // platform, and their desktop choice is persisted to localStorage so the
  // sidebar stays where they left it across reloads.
  const SIDEBAR_STORAGE_KEY = "folderBrowser:sidebarOpen";
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Track previous mobile state so we only reset on a real breakpoint cross,
  // not every render — otherwise a manual toggle would be wiped out on resize.
  const prevIsMobileRef = useRef<boolean | null>(null);

  useEffect(() => {
    const prev = prevIsMobileRef.current;
    prevIsMobileRef.current = isMobile;

    const readDesktopDefault = () => {
      try {
        const stored = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
        return stored === null ? true : stored === "true";
      } catch {
        return true;
      }
    };

    if (prev === null) {
      setSidebarOpen(isMobile ? false : readDesktopDefault());
      return;
    }
    if (prev !== isMobile) {
      setSidebarOpen(isMobile ? false : readDesktopDefault());
    }
  }, [isMobile]);

  useEffect(() => {
    if (isMobile || prevIsMobileRef.current === null) return;
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarOpen));
    } catch {
      // ignore quota / privacy errors
    }
  }, [sidebarOpen, isMobile]);


  // Search across all files (ignores current folder while active)
  const [query, setQuery] = useState("");
  // The latest search answer and the query it answers. Results stay visible
  // while a newer query is in flight; clearing the query drops them.
  const [search, setSearch] = useState<{ q: string; entries: FileEntry[] | null } | null>(null);
  const trimmedQuery = query.trim();
  if (!trimmedQuery && search) setSearch(null);
  const searchResults = trimmedQuery ? search?.entries ?? null : null;
  const searching = trimmedQuery !== "" && search?.q !== trimmedQuery;

  // Drag state
  const [draggingItem, setDraggingItem] = useState<FileEntry | null>(null);
  const [dragOverFolder, setDragOverFolder] = useState<string | null>(null);
  const [isDragOverDropZone, setIsDragOverDropZone] = useState(false);

  // Modals
  const [showNewFolderDialog, setShowNewFolderDialog] = useState(false);
  // Files → Agent tools → "Library": upload, describe and scope Library files (was Settings → Library).
  const [showLibrary, setShowLibrary] = useState(initialShowLibrary);
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Upload
  const [uploading, setUploading] = useState(false);
  /** Upload progress across the files being sent, 0–100; null when nothing's uploading. */
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  /** What's going up right now, shown in the progress bar over the file window. */
  const [uploadStatus, setUploadStatus] = useState<{ name: string; index: number; count: number; filing: boolean } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Context menu
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    entry: FileEntry;
  } | null>(null);

  // Selection (Finder-style): click selects one, ⌘/Ctrl-click toggles, Shift-click extends a
  // range from the last clicked item, and dragging on empty space draws a selection box.
  // Virtual folders ("Task outputs", "Agent tools") are never selectable.
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const anchorRef = useRef<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const tileRefs = useRef(new Map<string, HTMLDivElement>());
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [showMoveDialog, setShowMoveDialog] = useState(false);
  const [moveDestination, setMoveDestination] = useState<string | null>(null);
  const [showBulkDelete, setShowBulkDelete] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  // Items being dragged: the whole selection when the dragged item is part of it.
  const [draggingIds, setDraggingIds] = useState<string[]>([]);

  const loadFiles = useCallback(async (folderId: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchFolderListing(folderId);
      setEntries(data.entries);
      setBreadcrumbs(data.breadcrumbs);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load files");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadFolderTree = useCallback(async () => {
    setFolderTree(await fetchFolderTree());
  }, []);

  // Files → Task outputs: delete the output folders of tasks that have been deleted
  // (DELETE /api/files/deleted-task-outputs; protected files and their folders stay).
  const [cleaningOutputs, setCleaningOutputs] = useState(false);
  const cleanUpDeletedTaskOutputs = async () => {
    setCleaningOutputs(true);
    try {
      const res = await fetch("/api/files/deleted-task-outputs");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const s = (await res.json()) as { folders: number; files: number; bytes: number; keptProtected: number };
      if (s.files === 0 && s.keptProtected === 0 && s.folders === 0) {
        toast.info("There are no outputs of deleted tasks to clean up.");
        return;
      }
      const kept = s.keptProtected > 0 ? ` ${s.keptProtected} protected file${s.keptProtected === 1 ? " is" : "s are"} kept, with the folders that hold them.` : "";
      const ok = await confirm({
        title: "Clean up deleted tasks' outputs",
        description: `Delete the output folders of ${s.folders} deleted task${s.folders === 1 ? "" : "s"} (${s.files} file${s.files === 1 ? "" : "s"}, ${formatBytes(s.bytes)})? This cannot be undone.${kept}`,
        confirmLabel: "Delete",
        variant: "destructive",
      });
      if (!ok) return;
      const del = await fetch("/api/files/deleted-task-outputs", { method: "DELETE" });
      if (!del.ok) throw new Error(`HTTP ${del.status}`);
      const done = (await del.json()) as { files: number; bytes: number };
      toast.success(`Deleted ${done.files} file${done.files === 1 ? "" : "s"} (${formatBytes(done.bytes)})`);
      await loadFiles(currentFolder);
      void loadFolderTree();
    } catch (err) {
      toast.error(`Couldn't clean up: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCleaningOutputs(false);
    }
  };

  // Opening another folder shows the loading state straight away (adjusted
  // during render, so the previous folder's error never flashes).
  const [listedFolder, setListedFolder] = useState(currentFolder);
  if (listedFolder !== currentFolder) {
    setListedFolder(currentFolder);
    setLoading(true);
    setError(null);
    setSelected(new Set());
  }

  useEffect(() => {
    let cancelled = false;
    fetchFolderListing(currentFolder)
      .then((data) => {
        if (cancelled) return;
        setEntries(data.entries);
        setBreadcrumbs(data.breadcrumbs);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load files");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [currentFolder]);

  // Files → Agent tools: refresh quietly while something is downloading or being removed.
  const agentToolsBusy = currentFolder === AGENT_TOOLS_FOLDER_ID &&
    entries.some((e) => e.agentTool && AGENT_TOOL_BUSY_STATUSES.has(e.agentTool.status));
  useEffect(() => {
    if (!agentToolsBusy) return;
    let cancelled = false;
    const t = setInterval(() => {
      fetchFolderListing(AGENT_TOOLS_FOLDER_ID)
        .then((data) => { if (!cancelled) setEntries(data.entries); })
        .catch(() => {});
    }, 4000);
    return () => { cancelled = true; clearInterval(t); };
  }, [agentToolsBusy]);

  useEffect(() => {
    let cancelled = false;
    fetchFolderTree().then((tree) => {
      if (!cancelled) setFolderTree(tree);
    });
    return () => { cancelled = true; };
  }, []);

  // Debounced global search
  useEffect(() => {
    const q = query.trim();
    if (!q) return;
    let cancelled = false;
    const handle = setTimeout(() => {
      fetch(`/api/files?q=${encodeURIComponent(q)}`)
        .then((r) => r.json() as Promise<{ entries: FileEntry[] }>)
        .then((data) => {
          if (!cancelled) setSearch({ q, entries: data.entries });
        })
        .catch(() => {
          if (cancelled) return;
          toast.error("Search failed");
          setSearch((prev) => ({ q, entries: prev?.entries ?? null }));
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [query]);

  const navigate = useCallback((folderId: string | null) => {
    setCurrentFolder(folderId);
    setQuery("");
    // On mobile the sidebar is an overlay drawer — dismiss it once the user
    // has picked a folder so the file grid is visible again.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  // Hide context menu on click elsewhere
  useEffect(() => {
    const handler = () => setContextMenu(null);
    window.addEventListener("click", handler);
    return () => window.removeEventListener("click", handler);
  }, []);

  // Keyboard: Esc clears the selection, ⌘/Ctrl+A selects everything here, Delete or
  // ⌘/Ctrl+Backspace asks to delete the selection — ignored while typing or in a dialog/menu.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=menu]")) return;
      if (e.key === "Escape") { setSelected(new Set()); return; }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        const list = (searchResults ?? entries).filter((x) => !x.virtual);
        setSelected(new Set(list.map((x) => x.id)));
        return;
      }
      if ((e.key === "Delete" || (e.key === "Backspace" && (e.metaKey || e.ctrlKey))) && selected.size > 0) {
        e.preventDefault();
        setShowBulkDelete(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [entries, searchResults, selected]);

  // --- Folder creation ---
  const createFolder = async () => {
    if (!newFolderName.trim()) return;
    setCreatingFolder(true);
    try {
      const res = await fetch("/api/files", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newFolderName.trim(), parentId: currentFolder }),
      });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Failed to create folder");
      toast.success(`Folder "${newFolderName.trim()}" created`);
      setShowNewFolderDialog(false);
      setNewFolderName("");
      await loadFiles(currentFolder);
      await loadFolderTree();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create folder");
    } finally {
      setCreatingFolder(false);
    }
  };

  // --- File upload ---
  const uploadFiles = async (fileList: FileList | File[], targetFolderId = currentFolder) => {
    const filesToUpload = Array.from(fileList);
    if (!filesToUpload.length) return;
    setUploading(true);
    setUploadPct(0);
    try {
      // Each file goes up in chunks (any type or size: the proxy only buffers 10 MB of a
      // request), then the finished uploads are filed into the folder.
      const total = filesToUpload.reduce((n, f) => n + f.size, 0);
      let done = 0;
      const uploadIds: string[] = [];
      for (const [i, f] of filesToUpload.entries()) {
        setUploadStatus({ name: f.name, index: i, count: filesToUpload.length, filing: false });
        const up = await uploadInChunks(f, f.name, (sent) => setUploadPct(total > 0 ? Math.round(((done + sent) / total) * 100) : 100));
        uploadIds.push(up.id);
        done += f.size;
      }
      setUploadPct(100);
      setUploadStatus((st) => (st ? { ...st, filing: true } : st));
      const url = targetFolderId
        ? `/api/files/upload?parentId=${encodeURIComponent(targetFolderId)}`
        : "/api/files/upload";
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uploadIds }) });
      if (!res.ok) throw new Error(await uploadErrorOf(res));
      toast.success(
        `${filesToUpload.length} file${filesToUpload.length > 1 ? "s" : ""} uploaded`,
      );
      if (targetFolderId === currentFolder) await loadFiles(currentFolder);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
      setUploadPct(null);
      setUploadStatus(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  // --- Delete ---
  const deleteEntry = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/files/${encodeURIComponent(deleteTarget.id)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? "Delete failed");
      }
      toast.success(
        deleteTarget.agentTool
          ? `Removed "${deleteTarget.name}"`
          : `${deleteTarget.isFolder ? "Folder" : "File"} "${deleteTarget.name}" deleted`,
      );
      setDeleteTarget(null);
      if (deleteTarget.isFolder && deleteTarget.id === currentFolder) {
        const parts = breadcrumbs.slice(0, -1);
        setCurrentFolder(parts.length ? parts[parts.length - 1]!.id : null);
      } else {
        await loadFiles(currentFolder);
      }
      await loadFolderTree();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setDeleting(false);
    }
  };

  // --- Protect / unprotect from automatic cleanup ---
  // "Copy relative path": the `files/…` path to paste into a task's description or context —
  // the worker copies the file (or folder) into that same path in the agent's workspace.
  // The path comes from the server, but browsers only allow a clipboard write while the click
  // is still being handled (and `navigator.clipboard` doesn't exist at all over plain HTTP), so
  // the path is fetched as soon as the context menu opens and copied synchronously on click.
  const relativePathCache = useRef(new Map<string, { promise: Promise<string>; value?: string }>());
  const fetchRelativePath = useCallback((entry: FileEntry): Promise<string> => {
    const cached = relativePathCache.current.get(entry.id);
    if (cached) return cached.promise;
    const slot: { promise: Promise<string>; value?: string } = {
      promise: (async () => {
        const res = await fetch(`/api/files/${encodeURIComponent(entry.id)}/relative-path`);
        const data = await res.json().catch(() => ({})) as { path?: string; error?: string };
        if (!res.ok || !data.path) throw new Error(data.error ?? "Couldn't get the file's path");
        return data.path;
      })(),
    };
    slot.promise.then(
      (p) => { slot.value = p; },
      () => { relativePathCache.current.delete(entry.id); },
    );
    relativePathCache.current.set(entry.id, slot);
    return slot.promise;
  }, []);

  // Renames and moves change the path, so start fresh whenever the listing reloads.
  useEffect(() => {
    relativePathCache.current.clear();
  }, [entries]);

  const copyRelativePath = async (entry: FileEntry) => {
    const ready = relativePathCache.current.get(entry.id)?.value;
    try {
      let copied: string;
      if (ready) {
        // Already fetched: copy within the click (works over HTTP via the execCommand fallback).
        copied = ready;
        await copyToClipboard(copied);
      } else if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        // Still loading: hand the clipboard a promise so the write still counts as part of
        // the click (Safari and Chrome reject clipboard writes that start after an await).
        const pathPromise = fetchRelativePath(entry);
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ "text/plain": pathPromise.then((p) => new Blob([p], { type: "text/plain" })) }),
          ]);
          copied = await pathPromise;
        } catch {
          copied = await pathPromise;
          await copyToClipboard(copied);
        }
      } else {
        copied = await fetchRelativePath(entry);
        await copyToClipboard(copied);
      }
      toast.success(`Copied ${copied}`, {
        description: entry.agentTool
          ? "Every task's agent can already read it at that path."
          : "Paste it into a task's description or context — the agent gets the file at that path.",
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't copy the path");
    }
  };

  const toggleProtect = async (entry: FileEntry) => {
    const nextProtected = !entry.protected;
    try {
      const res = await fetch(`/api/files/${entry.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ protected: nextProtected }),
      });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Failed to update");
      toast.success(
        nextProtected
          ? `"${entry.name}" is now protected from automatic cleanup${entry.isFolder ? " (including its contents)" : ""}`
          : `"${entry.name}" is no longer protected`,
      );
      await loadFiles(currentFolder);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update");
    }
  };

  // --- Drag and drop (items) ---
  const handleItemDragStart = (e: React.DragEvent, entry: FileEntry) => {
    setDraggingItem(entry);
    setDraggingIds(selected.has(entry.id) && selected.size > 1 ? [...selected] : [entry.id]);
    e.dataTransfer.setData("text/plain", entry.id);
    e.dataTransfer.effectAllowed = "move";
  };

  const handleItemDragEnd = () => {
    setDraggingItem(null);
    setDraggingIds([]);
    setDragOverFolder(null);
  };

  const handleDropOnFolder = async (targetFolderId: string | null) => {
    setDragOverFolder(null);
    if (!draggingItem) return;
    if (draggingItem.id === targetFolderId) return;
    if (draggingItem.virtual) { setDraggingItem(null); return; }
    if (isVirtualFolderId(targetFolderId)) {
      toast.error(VIRTUAL_FOLDER_REFUSAL);
      setDraggingItem(null);
      return;
    }
    if (draggingIds.length > 1) {
      if (targetFolderId && draggingIds.includes(targetFolderId)) { setDraggingItem(null); return; }
      await bulkAction("move", draggingIds, targetFolderId);
      setDraggingItem(null);
      setDraggingIds([]);
      return;
    }

    try {
      const res = await fetch(`/api/files/${draggingItem.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentId: targetFolderId }),
      });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Move failed");
      toast.success(`Moved "${draggingItem.name}"`);
      await loadFiles(currentFolder);
      await loadFolderTree();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Move failed");
    } finally {
      setDraggingItem(null);
    }
  };

  // --- Bulk actions on the selection (POST /api/files/bulk) ---
  async function bulkAction(action: "delete" | "move" | "protect" | "unprotect", ids: string[], parentId?: string | null) {
    if (ids.length === 0) return false;
    setBulkBusy(true);
    try {
      const res = await fetch("/api/files/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ids, ...(action === "move" ? { parentId: parentId ?? null } : {}) }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `${action} failed`);
      const n = `${ids.length} item${ids.length === 1 ? "" : "s"}`;
      toast.success(
        action === "delete" ? `Deleted ${n}`
          : action === "move" ? `Moved ${n}`
            : action === "protect" ? `Protected ${n} from automatic cleanup`
              : `${n[0]!.toUpperCase()}${n.slice(1)} no longer protected`,
      );
      setSelected(new Set());
      if (isSearchMode) {
        const q = trimmedQuery;
        const fresh = await fetch(`/api/files?q=${encodeURIComponent(q)}`).then((r) => r.json() as Promise<{ entries: FileEntry[] }>).catch(() => null);
        if (fresh) setSearch({ q, entries: fresh.entries });
      }
      await loadFiles(currentFolder);
      await loadFolderTree();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `${action} failed`);
      return false;
    } finally {
      setBulkBusy(false);
    }
  }

  function selectableEntries(): FileEntry[] {
    // In the order shown, so Shift-click selects the range the user sees.
    return displayedEntries.filter((e) => !e.virtual);
  }

  const handleTileClick = (e: React.MouseEvent, entry: FileEntry) => {
    if (entry.virtual) { navigate(entry.id); return; }
    if (e.metaKey || e.ctrlKey) {
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(entry.id)) next.delete(entry.id); else next.add(entry.id);
        return next;
      });
      anchorRef.current = entry.id;
      return;
    }
    if (e.shiftKey && anchorRef.current) {
      const list = selectableEntries();
      const a = list.findIndex((x) => x.id === anchorRef.current);
      const b = list.findIndex((x) => x.id === entry.id);
      if (a !== -1 && b !== -1) {
        const [from, to] = a < b ? [a, b] : [b, a];
        setSelected(new Set(list.slice(from, to + 1).map((x) => x.id)));
        return;
      }
    }
    setSelected(new Set([entry.id]));
    anchorRef.current = entry.id;
  };

  const openEntry = (entry: FileEntry) => {
    if (entry.isFolder) navigate(entry.id);
    else if (isOpenableFile(entry)) router.push(`/files/${encodeURIComponent(entry.id)}`);
  };

  const toggleChecked = (entry: FileEntry) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(entry.id)) next.delete(entry.id); else next.add(entry.id);
      return next;
    });
    anchorRef.current = entry.id;
  };

  // Rubber-band selection: mouse down on empty space in the grid, drag to draw a box.
  const handleGridMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isTouch) return;
    if ((e.target as HTMLElement).closest("[data-file-tile], button, a, input")) return;
    const container = gridRef.current;
    if (!container) return;
    e.preventDefault();
    const origin = container.getBoundingClientRect();
    const toLocal = (cx: number, cy: number) => ({
      x: cx - origin.left + container.scrollLeft,
      y: cy - origin.top + container.scrollTop,
    });
    const start = toLocal(e.clientX, e.clientY);
    const additive = e.metaKey || e.ctrlKey || e.shiftKey;
    const base = additive ? new Set(selected) : new Set<string>();
    let moved = false;

    const onMove = (ev: MouseEvent) => {
      const cur = toLocal(ev.clientX, ev.clientY);
      if (!moved && Math.abs(cur.x - start.x) < 4 && Math.abs(cur.y - start.y) < 4) return;
      moved = true;
      const box = { x0: start.x, y0: start.y, x1: cur.x, y1: cur.y };
      setMarquee(box);
      const left = Math.min(box.x0, box.x1), right = Math.max(box.x0, box.x1);
      const top = Math.min(box.y0, box.y1), bottom = Math.max(box.y0, box.y1);
      const next = new Set(base);
      for (const [id, el] of tileRefs.current) {
        const r = el.getBoundingClientRect();
        const t = toLocal(r.left, r.top);
        if (t.x < right && t.x + r.width > left && t.y < bottom && t.y + r.height > top) next.add(id);
      }
      setSelected(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      setMarquee(null);
      if (!moved && !additive) setSelected(new Set());
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // Drop on the main area = move to current folder, or upload external files
  const handleDropOnMain = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOverDropZone(false);

    if (e.dataTransfer.files.length > 0 && !draggingItem) {
      if (isVirtualFolderId(currentFolder)) { toast.error(VIRTUAL_FOLDER_REFUSAL); return; }
      await uploadFiles(e.dataTransfer.files);
      return;
    }

    if (draggingItem) {
      await handleDropOnFolder(currentFolder);
    }
  };

  // Drop on folder item in grid
  const handleDropOnFolderEntry = async (e: React.DragEvent, entry: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverFolder(null);

    if (e.dataTransfer.files.length > 0 && !draggingItem) {
      if (entry.virtual) { toast.error(VIRTUAL_FOLDER_REFUSAL); return; }
      await uploadFiles(e.dataTransfer.files, entry.id);
      return;
    }

    if (draggingItem) {
      await handleDropOnFolder(entry.id);
    }
  };

  const displayedEntries = sortFileEntries(searchResults ?? entries, sort);
  const isSearchMode = searchResults !== null;
  // Inside "Task outputs" or "Agent tools": nothing can be created, uploaded or moved in.
  const inVirtualFolder = isVirtualFolderId(currentFolder);
  const hasDeletedTaskOutputs =
    currentFolder === TASK_OUTPUTS_FOLDER_ID && entries.some((e) => e.taskOutput && !e.taskId);
  const inAgentTools = currentFolder === AGENT_TOOLS_FOLDER_ID && !isSearchMode;
  const selectedEntries = displayedEntries.filter((e) => !e.virtual && selected.has(e.id));
  // Agent tools items can only be opened, downloaded and removed.
  const selectionHasAgentTools = selectedEntries.some((e) => e.agentTool);
  const selectionDeletable = selectedEntries.every(canDelete);
  const selectedIds = selectedEntries.map((e) => e.id);
  // "Create task with this file/folder attached": the new-task form references the item by its
  // `files/…` path, which the worker copies into the agent's workspace. Virtual folders and
  // Agent tools have no such path (agents already get Agent tools at their absolute path).
  const canAttachToTask = (entry: FileEntry) => !entry.virtual && !entry.agentTool;
  // A real folder (not Task outputs / Agent tools) can be downloaded whole as a ZIP.
  const canDownloadZip = (entry: FileEntry) => entry.isFolder && !entry.virtual && !entry.agentTool;
  const zipHref = (entry: FileEntry) => `/api/files/${encodeURIComponent(entry.id)}/zip`;
  const createTaskWith = (entry: FileEntry) => router.push(`/tasks/new?attachFile=${encodeURIComponent(entry.id)}`);
  const selectedSingleAttachable = selectedEntries.length === 1 && canAttachToTask(selectedEntries[0]!) ? selectedEntries[0]! : null;
  // Right-click, or an item's "⋯" on touch.
  const openItemMenu = (entry: FileEntry, x: number, y: number) => {
    setContextMenu({ x, y, entry });
    // Fetch the path now so "Copy relative path" can copy it within the click.
    if (!entry.agentTool || entry.agentTool.path) void fetchRelativePath(entry).catch(() => {});
  };
  const openMoveDialog = () => {
    setMoveDestination(null);
    setShowMoveDialog(true);
  };

  const sidebarBody = (
    <>
      <div className="p-3 border-b border-border flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground px-1">
          Folders
        </h2>
        {isMobile && (
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close folders"
            className="text-muted-foreground hover:text-foreground p-0.5 touch:-m-2 touch:p-3.5"
          >
            <X className="size-4" />
          </button>
        )}
      </div>
      <div className="flex-1 overflow-y-auto py-2">
        {/* Root */}
        <div
          className={cn(
            "flex items-center gap-1.5 px-3 py-1 touch:py-3 rounded-md cursor-pointer text-sm transition-colors mx-1 select-none",
            currentFolder === null
              ? "bg-primary/10 text-primary"
              : "text-muted-foreground hover:text-foreground hover:bg-muted",
            dragOverFolder === "root" && "bg-blue-500/20 text-blue-400 ring-1 ring-blue-400/40",
          )}
          onClick={() => navigate(null)}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOverFolder("root");
          }}
          onDragLeave={() => setDragOverFolder(null)}
          onDrop={(e) => {
            e.preventDefault();
            void handleDropOnFolder(null);
          }}
        >
          <Home className="size-4 shrink-0 text-muted-foreground" />
          <span>All Files</span>
        </div>

        {/* Folder tree */}
        {folderTree.map((node) => (
          <div key={node.id} className="mx-1">
            <FolderTreeItem
              node={node}
              currentFolder={currentFolder}
              onNavigate={navigate}
              dragOverFolder={dragOverFolder}
              onDragOver={setDragOverFolder}
              onDragLeave={() => setDragOverFolder(null)}
              onDrop={(targetFolder) => void handleDropOnFolder(targetFolder)}
            />
          </div>
        ))}
      </div>
    </>
  );

  return (
    <div className="flex h-[calc(100dvh-10rem)] min-h-96 max-md:h-[calc(100dvh-5rem)] rounded-xl border border-border bg-card overflow-hidden">
      {/* Sidebar — an overlay drawer on mobile, a collapsible column on desktop */}
      {isMobile ? (
        sidebarOpen && (
          <BodyPortal>
            <div
              className="fixed inset-0 z-40 bg-black/50"
              onClick={() => setSidebarOpen(false)}
            />
            <div className="fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] bg-card border-r border-border flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
              {sidebarBody}
            </div>
          </BodyPortal>
        )
      ) : (
        sidebarOpen && (
          <div className="w-52 shrink-0 border-r border-border bg-muted/30 flex flex-col">
            {sidebarBody}
          </div>
        )
      )}

      {/* Main content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4 py-3 border-b border-border shrink-0">
          {/* Sidebar toggle */}
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 px-2"
            onClick={() => setSidebarOpen((v) => !v)}
            aria-label={sidebarOpen ? "Hide folders" : "Show folders"}
            title={sidebarOpen ? "Hide folders" : "Show folders"}
          >
            <PanelLeft className="size-4" />
          </Button>

          {/* Breadcrumbs */}
          {!isSearchMode && (
            <div className="flex items-center gap-1 text-sm flex-1 min-w-0 overflow-x-auto max-sm:basis-[calc(100%-4rem)] touch:[&_button]:min-h-11">
              <button
                className={cn(
                  "text-muted-foreground hover:text-foreground transition-colors flex items-center gap-1 shrink-0",
                  currentFolder === null && "text-foreground font-medium",
                )}
                onClick={() => navigate(null)}
              >
                <Home className="size-3.5" />
                <span>Files</span>
              </button>
              {breadcrumbs.map((crumb) => (
                <span key={crumb.id} className="flex items-center gap-1 shrink-0">
                  <ChevronRight className="size-3.5 text-muted-foreground/50" />
                  <button
                    className={cn(
                      "text-muted-foreground hover:text-foreground transition-colors",
                      crumb.id === currentFolder && "text-foreground font-medium",
                    )}
                    onClick={() => navigate(crumb.id)}
                  >
                    {crumb.name}
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Search — full width on its own row on mobile, inline on desktop */}
          <div className="relative order-last w-full sm:order-none sm:w-auto sm:flex-1 sm:min-w-0 sm:max-w-xs">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground pointer-events-none" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search all files…"
              className="pl-8 pr-7 h-8 text-sm"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors touch:right-0 touch:p-3.5"
                aria-label="Clear search"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          {/* Icons / list, like Finder's toolbar */}
          <ViewModeToggle view={viewMode} />

          {/* Selection actions */}
          {selectedEntries.length > 0 && (
            <div className="flex items-center gap-1 shrink-0">
              <span className="text-xs text-muted-foreground px-1">{selectedEntries.length} selected</span>
              <DropdownMenu>
                <DropdownMenuTrigger className={buttonVariants({ variant: "outline", size: "sm" })} disabled={bulkBusy}>
                  Actions
                  <ChevronDown className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {selectedEntries.length === 1 && (selectedEntries[0]!.isFolder || isOpenableFile(selectedEntries[0]!)) && (
                    <DropdownMenuItem onClick={() => openEntry(selectedEntries[0]!)}>
                      <FolderOpen />
                      Open
                    </DropdownMenuItem>
                  )}
                  {selectedEntries.length === 1 && isOpenableFile(selectedEntries[0]!) && (
                    <DropdownMenuItem render={<a href={`/api/files/${encodeURIComponent(selectedEntries[0]!.id)}/download`} download={selectedEntries[0]!.name} />}>
                      <Download />
                      Download
                    </DropdownMenuItem>
                  )}
                  {selectedEntries.length === 1 && canDownloadZip(selectedEntries[0]!) && (
                    <DropdownMenuItem render={<a href={zipHref(selectedEntries[0]!)} download={`${selectedEntries[0]!.name}.zip`} />}>
                      <FolderDown />
                      Download as ZIP
                    </DropdownMenuItem>
                  )}
                  {selectedSingleAttachable && (
                    <DropdownMenuItem onClick={() => createTaskWith(selectedSingleAttachable)}>
                      <ListPlus />
                      Create task with this {selectedSingleAttachable.isFolder ? "folder" : "file"}
                    </DropdownMenuItem>
                  )}
                  {!selectionHasAgentTools && (
                    <DropdownMenuItem onClick={openMoveDialog}>
                      <FolderInput />
                      Move to…
                    </DropdownMenuItem>
                  )}
                  {!selectionHasAgentTools && selectedEntries.some((e) => !e.protected) && (
                    <DropdownMenuItem onClick={() => void bulkAction("protect", selectedIds)}>
                      <Shield />
                      Protect from cleanup
                    </DropdownMenuItem>
                  )}
                  {!selectionHasAgentTools && selectedEntries.some((e) => e.protected) && (
                    <DropdownMenuItem onClick={() => void bulkAction("unprotect", selectedIds)}>
                      <ShieldOff />
                      Unprotect
                    </DropdownMenuItem>
                  )}
                  {selectionDeletable && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onClick={() => setShowBulkDelete(true)}>
                        <Trash2 />
                        {selectionHasAgentTools
                          ? (selectedEntries.length === 1 ? "Remove" : `Remove ${selectedEntries.length} items`)
                          : (selectedEntries.length === 1 ? "Delete" : `Delete ${selectedEntries.length} items`)}
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button variant="ghost" size="sm" className="px-2" onClick={() => setSelected(new Set())} title="Clear selection (Esc)" aria-label="Clear selection">
                <X className="size-4" />
              </Button>
            </div>
          )}

          {/* Actions */}
          {!isSearchMode && selectedEntries.length === 0 && (
            <div className="flex items-center gap-2 shrink-0">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void loadFiles(currentFolder)}
                title="Refresh"
              >
                <RefreshCw className="size-4" />
              </Button>
              {hasDeletedTaskOutputs && (
                <Button
                  variant="outline"
                  size="sm"
                  className="px-2 sm:px-3"
                  onClick={() => void cleanUpDeletedTaskOutputs()}
                  disabled={cleaningOutputs}
                  title="Delete the output folders of tasks that have been deleted (protected files are kept)"
                >
                  <Trash2 className="size-4 sm:mr-1.5" />
                  <span className="hidden sm:inline">Clean up deleted tasks&apos; outputs</span>
                </Button>
              )}
              {inAgentTools && (
                <Button
                  variant="default"
                  size="sm"
                  className="px-2 sm:px-3"
                  onClick={() => setShowLibrary(true)}
                  title="Upload and describe Library files agents can use on any task"
                >
                  <Library className="size-4 sm:mr-1.5" />
                  <span className="hidden sm:inline">Library</span>
                </Button>
              )}
              {currentFolder !== null && !inVirtualFolder && (
                <Button
                  variant="outline"
                  size="sm"
                  className="px-2 sm:px-3"
                  onClick={() =>
                    router.push(`/tasks/new?attachFile=${encodeURIComponent(currentFolder)}`)
                  }
                  title="Create a task with this folder"
                >
                  <ListPlus className="size-4 sm:mr-1.5" />
                  <span className="hidden sm:inline">Create Task</span>
                </Button>
              )}
              {!inVirtualFolder && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    className="px-2 sm:px-3"
                    onClick={() => {
                      setNewFolderName("");
                      setShowNewFolderDialog(true);
                    }}
                    title="New Folder"
                  >
                    <FolderPlus className="size-4 sm:mr-1.5" />
                    <span className="hidden sm:inline">New Folder</span>
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    className="px-2 sm:px-3"
                    disabled={uploading}
                    onClick={() => fileInputRef.current?.click()}
                    title="Upload"
                  >
                    <Upload className="size-4 sm:mr-1.5" />
                    <span className="hidden sm:inline">{uploading ? `Uploading… ${uploadPct ?? 0}%` : "Upload"}</span>
                  </Button>
                </>
              )}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) void uploadFiles(e.target.files);
                }}
              />
            </div>
          )}
        </div>

        {uploading && (
          <div
            role="status"
            aria-live="polite"
            className="border-b border-border bg-primary/5 px-4 py-2.5"
          >
            <div className="flex items-center gap-2 text-sm">
              <Upload className="size-4 shrink-0 text-primary animate-pulse" />
              <span className="font-medium shrink-0">
                {uploadStatus?.filing ? "Finishing upload…" : "Uploading…"}
              </span>
              {uploadStatus && (
                <span className="min-w-0 truncate text-muted-foreground" title={uploadStatus.name}>
                  {uploadStatus.count > 1
                    ? `${uploadStatus.name} (${uploadStatus.index + 1} of ${uploadStatus.count})`
                    : uploadStatus.name}
                </span>
              )}
              <span className="ml-auto shrink-0 tabular-nums font-semibold">{uploadPct ?? 0}%</span>
            </div>
            <div
              className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-label="Upload progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={uploadPct ?? 0}
            >
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-200"
                style={{ width: `${uploadPct ?? 0}%` }}
              />
            </div>
          </div>
        )}

        {/* File grid drop zone */}
        <div
          ref={gridRef}
          onMouseDown={handleGridMouseDown}
          className={cn(
            "relative flex-1 overflow-y-auto p-4 transition-colors",
            marquee && "select-none",
            isDragOverDropZone && "bg-blue-500/5 ring-2 ring-inset ring-blue-400/30",
          )}
          onDragOver={(e) => {
            if (isSearchMode || inVirtualFolder) return;
            e.preventDefault();
            setIsDragOverDropZone(true);
          }}
          onDragLeave={() => setIsDragOverDropZone(false)}
          onDrop={(e) => !isSearchMode && void handleDropOnMain(e)}
        >
          {marquee && (
            <div
              aria-hidden
              className="pointer-events-none absolute z-10 rounded-sm border border-blue-400/70 bg-blue-500/15"
              style={{
                left: Math.min(marquee.x0, marquee.x1),
                top: Math.min(marquee.y0, marquee.y1),
                width: Math.abs(marquee.x1 - marquee.x0),
                height: Math.abs(marquee.y1 - marquee.y0),
              }}
            />
          )}
          {loading || searching ? (
            <div className="flex items-center justify-center h-40 text-muted-foreground text-sm gap-2">
              <RefreshCw className="size-4 animate-spin" />
              Loading…
            </div>
          ) : error ? (
            <div className="flex flex-col items-center justify-center h-40 gap-3 text-destructive">
              <AlertCircle className="size-8" />
              <p className="text-sm">{error}</p>
              <Button variant="outline" size="sm" onClick={() => void loadFiles(currentFolder)}>
                Retry
              </Button>
            </div>
          ) : displayedEntries.length === 0 ? (
            isSearchMode ? (
              <div className="flex flex-col items-center justify-center h-40 gap-2 text-muted-foreground">
                <Search size={28} className="text-muted-foreground/40" />
                <p className="text-sm">No files match &ldquo;{query}&rdquo;.</p>
              </div>
            ) : (
              inVirtualFolder ? (
                <div className="flex flex-col items-center justify-center h-40 gap-2 text-muted-foreground">
                  <p className="text-sm">{inAgentTools ? "Nothing downloaded yet." : "No task has saved any files yet."}</p>
                </div>
              ) : (
              <div className="flex flex-col items-center justify-center h-40 gap-3 text-muted-foreground">
                <div className="size-12 rounded-xl border-2 border-dashed border-border flex items-center justify-center">
                  <Upload className="size-5 text-muted-foreground/50" />
                </div>
                <p className="text-sm text-center">
                  Drop files here or click <strong className="text-foreground">Upload</strong>
                  <br />
                  <span className="text-xs">to add files to this folder</span>
                </p>
              </div>
              )
            )
          ) : (
            <FileEntriesView
              view={viewMode}
              sort={sort}
              onSort={toggleSort}
              compact={compactList}
            >
              {displayedEntries.map((entry) => {
                const isImage = !entry.isFolder && isImageFile(entry);
                const isDragTarget = dragOverFolder === entry.id;
                const isDragging = draggingItem?.id === entry.id || (draggingItem !== null && draggingIds.includes(entry.id));
                const isSelected = !entry.virtual && selected.has(entry.id);
                // The context menu opens at the pointer, on the tile's edge: hold one highlight
                // while it's open so hovering on and off the tile doesn't make it pulse.
                const hasContextMenu = contextMenu?.entry.id === entry.id;
                // On touch, a tap opens (selection is via the checkbox, the item's menu via "⋯"); with a mouse, a click
                // selects and a double-click opens, like Finder.
                const href = !isTouch || !isOpenableFile(entry) ? undefined : `/files/${encodeURIComponent(entry.id)}`;
                const tool = entry.agentTool;
                const toolStatusLabel = tool && tool.status !== "installed" ? AGENT_TOOL_STATUS_LABELS[tool.status] ?? null : null;
                const isList = viewMode === "list";
                const deletedTaskOutput =
                  currentFolder === TASK_OUTPUTS_FOLDER_ID && !isSearchMode && entry.taskOutput && !entry.taskId;

                const icon = (iconSize: string, folderSize: string) =>
                  entry.isFolder ? (
                    isDragTarget ? (
                      <FolderOpen className={cn(folderSize, "shrink-0 text-amber-400", !isList && "drop-shadow-md")} />
                    ) : (
                      <Folder className={cn(folderSize, "shrink-0 text-amber-400", !isList && "drop-shadow-md")} />
                    )
                  ) : (
                    (tool && agentToolIcon(tool, iconSize)) ??
                    getFileIcon({ name: entry.name, ext: getFileExt(entry.name), mimeType: entry.mimeType }, iconSize)
                  );

                // Agent tools: a spinner while downloading/removing, a warning when it failed.
                const toolBadge = tool && (AGENT_TOOL_BUSY_STATUSES.has(tool.status) ? (
                  <span className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center size-4 rounded-full bg-card border border-border">
                    <Loader2 className="size-2.5 animate-spin" />
                  </span>
                ) : tool.status === "failed" ? (
                  <span className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center size-4 rounded-full bg-card border border-border text-destructive">
                    <AlertCircle className="size-2.5" />
                  </span>
                ) : null);

                const protectedBadge = entry.protected && (
                  <span
                    className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center size-4 rounded-full bg-card border border-border text-emerald-400"
                    title="Protected from automatic cleanup"
                  >
                    <Shield className="size-2.5 fill-current" />
                  </span>
                );

                const inner = isList ? (
                  <>
                    {/* Name: icon + one line, shortened in the middle */}
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="relative shrink-0 flex items-center justify-center size-5">
                        {isImage ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={`/api/files/${encodeURIComponent(entry.id)}/download`}
                            alt=""
                            className="size-5 object-cover rounded-sm border border-border"
                            draggable={false}
                          />
                        ) : (
                          icon("size-4", "size-4")
                        )}
                        {entry.protected && (
                          <Shield
                            className="absolute -bottom-1 -right-1 size-2.5 fill-current text-emerald-400"
                            aria-label="Protected from automatic cleanup"
                          />
                        )}
                        {toolBadge}
                      </span>
                      <span className="flex flex-col min-w-0 flex-1">
                        <MiddleTruncate text={entry.name} className="text-sm text-foreground" title={entry.name} />
                        {isSearchMode && entry.task && (
                          <MiddleTruncate text={`↳ ${entry.task.title}`} className="text-[10px] text-muted-foreground/70" title={entry.task.title} />
                        )}
                        {deletedTaskOutput && (
                          <span className="text-[10px] text-muted-foreground/70" title="The task that made these outputs has been deleted">
                            Task deleted
                          </span>
                        )}
                      </span>
                    </span>
                    {!compactList && (
                      <span className={cn("text-xs whitespace-nowrap tabular-nums truncate", tool?.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
                        {entry.virtual ? "--" : toolStatusLabel ?? (formatModified(entry.updatedAt) || "--")}
                      </span>
                    )}
                    {!compactList && (
                      <span
                        className="text-xs whitespace-nowrap tabular-nums truncate text-muted-foreground"
                        title={entry.lastAccessedAt ? `Last accessed by ${entry.lastAccessedBy === "agent" ? "an agent" : "a user"}` : "Not accessed since tracking started"}
                      >
                        {entry.virtual || entry.isFolder || !entry.lastAccessedAt ? "--" : (
                          <>
                            {formatModified(entry.lastAccessedAt)}
                            {entry.lastAccessedBy === "agent" && <span className="ml-1 text-[10px] text-muted-foreground/70">· agent</span>}
                          </>
                        )}
                      </span>
                    )}
                    <span className="text-xs text-muted-foreground text-right whitespace-nowrap tabular-nums">
                      {entry.isFolder ? "--" : formatSize(entry.size) || "--"}
                    </span>
                    {!compactList && (
                      <span className="text-xs text-muted-foreground truncate">
                        {tool?.kindLabel ?? getFileKindLabel({ name: entry.name, isFolder: entry.isFolder, mimeType: entry.mimeType })}
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    {/* Thumbnail or icon — a touch smaller on mobile so two
                        items fit comfortably side-by-side at typical phone widths. */}
                    <div className="relative w-12 h-12 sm:w-16 sm:h-16 flex items-center justify-center">
                      {isImage ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={`/api/files/${encodeURIComponent(entry.id)}/download`}
                          alt={entry.name}
                          className="w-full h-full object-cover rounded-lg border border-border"
                          draggable={false}
                        />
                      ) : (
                        icon("size-9 sm:size-12", "size-10 sm:size-14")
                      )}
                      {protectedBadge}
                      {toolBadge}
                    </div>

                    {/* Name: wraps onto two lines, then is shortened in the middle like Finder */}
                    <MiddleTruncate
                      text={entry.name}
                      lines={2}
                      className="text-xs text-center text-foreground leading-tight w-full"
                      title={entry.name}
                    />

                    {deletedTaskOutput && (
                      <span className="text-[10px] text-muted-foreground/70" title="The task that made these outputs has been deleted">
                        Task deleted
                      </span>
                    )}

                    {isSearchMode && entry.task && (
                      <MiddleTruncate
                        text={`↳ ${entry.task.title}`}
                        className="text-[10px] text-muted-foreground/70 w-full text-center"
                        title={entry.task.title}
                      />
                    )}

                    {/* File size (or, for Agent tools, its download status) */}
                    {toolStatusLabel ? (
                      <span className={cn("text-[10px]", tool?.status === "failed" ? "text-destructive" : "text-muted-foreground/60")}>
                        {toolStatusLabel}
                      </span>
                    ) : !entry.isFolder && entry.size != null && (
                      <span className="text-[10px] text-muted-foreground/60">
                        {formatSize(entry.size)}
                      </span>
                    )}
                  </>
                );

                return (
                  <div
                    key={entry.id}
                    title={tool ? [tool.description, tool.status === "failed" && tool.detail ? `Failed: ${tool.detail}` : null].filter(Boolean).join("\n") : undefined}
                    draggable={!isSearchMode && !entry.virtual && !tool}
                    onDragStart={(e) => !isSearchMode && !entry.virtual && !tool && handleItemDragStart(e, entry)}
                    onDragEnd={handleItemDragEnd}
                    onDragOver={(e) => {
                      if (!isSearchMode && entry.isFolder) {
                        e.preventDefault();
                        e.stopPropagation();
                        setDragOverFolder(entry.id);
                      }
                    }}
                    onDragLeave={(e) => {
                      e.stopPropagation();
                      // dragleave also fires when the pointer moves onto the tile's own icon or
                      // label; clearing then would make the drop highlight flicker.
                      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                      if (dragOverFolder === entry.id) setDragOverFolder(null);
                    }}
                    onDrop={
                      !isSearchMode && entry.isFolder
                        ? (e) => void handleDropOnFolderEntry(e, entry)
                        : undefined
                    }
                    ref={(el) => {
                      if (el && !entry.virtual) tileRefs.current.set(entry.id, el);
                      else tileRefs.current.delete(entry.id);
                    }}
                    data-file-tile
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest("button, a")) return;
                      if (isTouch) {
                        if (entry.isFolder) navigate(entry.id);
                        return;
                      }
                      handleTileClick(e, entry);
                    }}
                    onDoubleClick={(e) => {
                      if (isTouch || entry.virtual) return;
                      if ((e.target as HTMLElement).closest("button, a")) return;
                      openEntry(entry);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      if (entry.virtual) return;
                      if (!selected.has(entry.id)) {
                        setSelected(new Set([entry.id]));
                        anchorRef.current = entry.id;
                      }
                      openItemMenu(entry, e.clientX, e.clientY);
                    }}
                    className={cn(
                      "group relative select-none transition-colors",
                      isList
                        ? cn(
                            fileListGrid(compactList),
                            "items-center gap-3 rounded-md pl-7 py-1.5 border border-transparent",
                            // Room for the checkbox and the always-visible "⋯" on touch devices.
                            "pr-2 touch:pl-10 touch:pr-12 touch:py-3",
                            isSelected || hasContextMenu ? "bg-blue-500/20" : "hover:bg-muted/50 even:bg-muted/20",
                          )
                        : cn(
                            "flex flex-col items-center gap-1.5 sm:gap-2 p-2 sm:p-3 rounded-xl border border-transparent transition-all hover:border-border hover:bg-muted/50",
                            isSelected && !hasContextMenu && "border-blue-400/60 bg-blue-500/15 hover:border-blue-400/70 hover:bg-blue-500/20",
                            hasContextMenu && "border-blue-400/70 bg-blue-500/20 hover:border-blue-400/70 hover:bg-blue-500/20",
                          ),
                      entry.isFolder || entry.virtual || (tool && isOpenableFile(entry)) ? "cursor-pointer" : "cursor-default",
                      isDragging && "opacity-40",
                      isDragTarget && (isList
                        ? "border-blue-400/60 bg-blue-500/10 ring-2 ring-blue-400/30"
                        : "border-blue-400/60 bg-blue-500/10 ring-2 ring-blue-400/30 scale-105"),
                    )}
                  >
                    {href ? (
                      <Link
                        href={href}
                        className={isList ? cn(fileListGrid(compactList), "col-span-full items-center gap-3 min-w-0") : "flex flex-col items-center gap-2 w-full"}
                      >
                        {inner}
                      </Link>
                    ) : (
                      inner
                    )}

                    {/* Selection checkbox — shown on hover, whenever something is selected, and
                        always on touch devices (where it's the only way to select). */}
                    {!entry.virtual && (
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={isSelected}
                        aria-label={isSelected ? `Deselect ${entry.name}` : `Select ${entry.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleChecked(entry);
                        }}
                        className={cn(
                          "absolute size-4 touch:size-5 rounded border items-center justify-center transition-colors touch:before:absolute touch:before:-inset-3 touch:before:content-['']",
                          isList ? "left-1.5 touch:left-2.5 top-1/2 -translate-y-1/2" : "top-1.5 left-1.5",
                          isSelected
                            ? "flex bg-blue-500 border-blue-500 text-white"
                            : "border-muted-foreground/50 bg-card/80 hover:border-foreground",
                          !isSelected && (isTouch || selectedEntries.length > 0 ? "flex" : "hidden group-hover:flex"),
                        )}
                      >
                        {isSelected && <Check className="size-3" strokeWidth={3} />}
                      </button>
                    )}

                    {/* Item actions: icons on hover with a mouse. On touch, one "⋯" that opens the
                        same menu as a right-click: four icons don't fit a tile at a size a
                        finger can hit, and iOS has no right-click. */}
                    {isTouch ? !entry.virtual && selectedEntries.length <= 1 && (
                      <button
                        type="button"
                        data-point-menu-trigger
                        aria-haspopup="menu"
                        aria-expanded={hasContextMenu}
                        aria-label={`Actions for ${entry.name}`}
                        className={cn(
                          "absolute flex size-11 items-center justify-center text-muted-foreground",
                          isList ? "right-0.5 top-1/2 -translate-y-1/2" : "right-0 top-0",
                        )}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (hasContextMenu) { setContextMenu(null); return; }
                          const box = e.currentTarget.getBoundingClientRect();
                          openItemMenu(entry, box.left, box.bottom);
                        }}
                      >
                        <MoreHorizontal className="size-4" />
                      </button>
                    ) : (
                    <div
                      className={cn(
                        "absolute items-center gap-0.5",
                        isList
                          ? "right-1.5 top-1/2 -translate-y-1/2 rounded-md bg-card/90 backdrop-blur-sm px-0.5"
                          : "top-1 right-1 sm:top-1.5 sm:right-1.5",
                        "hidden group-hover:flex",
                        (entry.virtual || selectedEntries.length > 1) && "!hidden",
                      )}
                    >
                      {entry.isFolder && !isSearchMode && (
                        <button
                          type="button"
                          className="p-1 rounded bg-card/70 backdrop-blur-sm sm:bg-transparent hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                          title="Create task with this folder"
                          aria-label="Create task with this folder"
                          onClick={(e) => {
                            e.stopPropagation();
                            createTaskWith(entry);
                          }}
                        >
                          <ListPlus className="size-3" />
                        </button>
                      )}
                      {isOpenableFile(entry) && (
                        <a
                          href={`/api/files/${encodeURIComponent(entry.id)}/download`}
                          download={entry.name}
                          onClick={(e) => e.stopPropagation()}
                          className="p-1 rounded bg-card/70 backdrop-blur-sm sm:bg-transparent hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                          title="Download"
                          aria-label="Download"
                        >
                          <Download className="size-3" />
                        </a>
                      )}
                      {!isSearchMode && !tool && (
                        <button
                          type="button"
                          className={cn(
                            "p-1 rounded bg-card/70 backdrop-blur-sm sm:bg-transparent hover:bg-muted transition-colors",
                            entry.protected
                              ? "text-emerald-400 hover:text-emerald-300"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          title={
                            entry.protected
                              ? "Unprotect from automatic cleanup"
                              : "Protect from automatic cleanup"
                          }
                          aria-label={entry.protected ? "Unprotect" : "Protect from cleanup"}
                          onClick={(e) => {
                            e.stopPropagation();
                            void toggleProtect(entry);
                          }}
                        >
                          {entry.protected ? (
                            <Shield className="size-3 fill-current" />
                          ) : (
                            <ShieldOff className="size-3" />
                          )}
                        </button>
                      )}
                      {canDelete(entry) && (
                        <button
                          type="button"
                          className="p-1 rounded bg-card/70 backdrop-blur-sm sm:bg-transparent hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
                          title={tool ? "Remove" : "Delete"}
                          aria-label={tool ? "Remove" : "Delete"}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteTarget(entry);
                          }}
                        >
                          <Trash2 className="size-3" />
                        </button>
                      )}
                    </div>
                    )}
                  </div>
                );
              })}
            </FileEntriesView>
          )}
        </div>

        {/* Status bar */}
        {!loading && !error && (
          <div className="border-t border-border px-4 py-1.5 flex items-center gap-4 text-xs text-muted-foreground shrink-0">
            <span>
              {isSearchMode
                ? `${displayedEntries.length} result${displayedEntries.length !== 1 ? "s" : ""}`
                : `${displayedEntries.length} item${displayedEntries.length !== 1 ? "s" : ""}`}
            </span>
            {selectedEntries.length > 0 && !draggingItem && (
              <span>{selectedEntries.length} selected</span>
            )}
            {draggingItem && (
              <span className="text-blue-400">
                {draggingIds.length > 1
                  ? `Dragging ${draggingIds.length} items, drop on a folder to move`
                  : <>Dragging &ldquo;{draggingItem.name}&rdquo;, drop on a folder to move</>}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Context menu — for a multi-item selection it acts on all of it */}
      {contextMenu && selectedEntries.length > 1 && selected.has(contextMenu.entry.id) && (
        <PointMenu x={contextMenu.x} y={contextMenu.y} onClose={() => setContextMenu(null)}>
          <div className="px-3 py-1.5 text-xs text-muted-foreground">{selectedEntries.length} items</div>
          {!selectionHasAgentTools && (
            <>
              <button
                type="button"
                className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
                onClick={() => { setContextMenu(null); openMoveDialog(); }}
              >
                <FolderInput className="size-3.5" />
                Move to…
              </button>
              <button
                type="button"
                className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
                onClick={() => { setContextMenu(null); void bulkAction("protect", selectedIds); }}
              >
                <Shield className="size-3.5" />
                Protect from cleanup
              </button>
              <button
                type="button"
                className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
                onClick={() => { setContextMenu(null); void bulkAction("unprotect", selectedIds); }}
              >
                <ShieldOff className="size-3.5" />
                Unprotect
              </button>
            </>
          )}
          {selectionDeletable && (
            <button
              type="button"
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-destructive/10 text-destructive transition-colors text-left"
              onClick={() => { setContextMenu(null); setShowBulkDelete(true); }}
            >
              <Trash2 className="size-3.5" />
              {selectionHasAgentTools ? "Remove" : "Delete"} {selectedEntries.length} items
            </button>
          )}
        </PointMenu>
      )}
      {contextMenu && !(selectedEntries.length > 1 && selected.has(contextMenu.entry.id)) && (
        <PointMenu x={contextMenu.x} y={contextMenu.y} onClose={() => setContextMenu(null)}>
          {isOpenableFile(contextMenu.entry) && (
            <button
              type="button"
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
              onClick={() => {
                openEntry(contextMenu.entry);
                setContextMenu(null);
              }}
            >
              <Eye className="size-3.5" />
              Open
            </button>
          )}
          {isOpenableFile(contextMenu.entry) && (
            <a
              href={`/api/files/${encodeURIComponent(contextMenu.entry.id)}/download`}
              download={contextMenu.entry.name}
              className="flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors cursor-pointer"
              onClick={() => setContextMenu(null)}
            >
              <Download className="size-3.5" />
              Download
            </a>
          )}
          {canDownloadZip(contextMenu.entry) && (
            <a
              href={zipHref(contextMenu.entry)}
              download={`${contextMenu.entry.name}.zip`}
              className="flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors cursor-pointer"
              onClick={() => setContextMenu(null)}
            >
              <FolderDown className="size-3.5" />
              Download as ZIP
            </a>
          )}
          {!contextMenu.entry.virtual && (!contextMenu.entry.agentTool || contextMenu.entry.agentTool.path) && (
            <button
              type="button"
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
              onClick={() => {
                void copyRelativePath(contextMenu.entry);
                setContextMenu(null);
              }}
            >
              <Copy className="size-3.5" />
              {contextMenu.entry.agentTool ? "Copy path" : "Copy relative path"}
            </button>
          )}
          {contextMenu.entry.agentTool?.manage && (
            <Link
              href={contextMenu.entry.agentTool.manage.href}
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
              onClick={() => setContextMenu(null)}
            >
              <Settings2 className="size-3.5" />
              {contextMenu.entry.agentTool.manage.label}
            </Link>
          )}
          {contextMenu.entry.isFolder && (
            <button
              type="button"
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
              onClick={() => {
                navigate(contextMenu.entry.id);
                setContextMenu(null);
              }}
            >
              <FolderOpen className="size-3.5" />
              Open
            </button>
          )}
          {canAttachToTask(contextMenu.entry) && (
            <button
              type="button"
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
              onClick={() => {
                createTaskWith(contextMenu.entry);
                setContextMenu(null);
              }}
            >
              <ListPlus className="size-3.5" />
              Create task with this {contextMenu.entry.isFolder ? "folder" : "file"}
            </button>
          )}
          {!contextMenu.entry.agentTool && (
          <button
            type="button"
            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
            onClick={() => {
              setSelected(new Set([contextMenu.entry.id]));
              setContextMenu(null);
              openMoveDialog();
            }}
          >
            <FolderInput className="size-3.5" />
            Move to…
          </button>
          )}
          {!contextMenu.entry.agentTool && (
          <button
            type="button"
            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-muted transition-colors text-left"
            onClick={() => {
              void toggleProtect(contextMenu.entry);
              setContextMenu(null);
            }}
          >
            {contextMenu.entry.protected ? (
              <>
                <ShieldOff className="size-3.5" />
                Unprotect
              </>
            ) : (
              <>
                <Shield className="size-3.5" />
                Protect from cleanup
              </>
            )}
          </button>
          )}
          {canDelete(contextMenu.entry) && (
          <button
            type="button"
            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-destructive/10 text-destructive transition-colors text-left"
            onClick={() => {
              setDeleteTarget(contextMenu.entry);
              setContextMenu(null);
            }}
          >
            <Trash2 className="size-3.5" />
            {contextMenu.entry.agentTool ? "Remove" : "Delete"}
          </button>
          )}
        </PointMenu>
      )}

      {/* Library manager (Files → Agent tools) */}
      <Dialog open={showLibrary} onOpenChange={setShowLibrary}>
        <DialogContent className="sm:max-w-3xl max-h-[85dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="sr-only">Library</DialogTitle>
          </DialogHeader>
          <LibraryManager onChanged={() => { if (currentFolder === AGENT_TOOLS_FOLDER_ID) void loadFiles(AGENT_TOOLS_FOLDER_ID); }} />
        </DialogContent>
      </Dialog>

      {/* New Folder Dialog */}
      <Dialog open={showNewFolderDialog} onOpenChange={setShowNewFolderDialog}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>New Folder</DialogTitle>
          </DialogHeader>
          <div className="py-2">
            <Input
              placeholder="Folder name"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void createFolder();
                if (e.key === "Escape") setShowNewFolderDialog(false);
              }}
              autoFocus
            />
            {breadcrumbs.length > 0 && (
              <p className="text-xs text-muted-foreground mt-1.5">
                Will be created inside{" "}
                <code className="bg-muted px-1 py-0.5 rounded">
                  {breadcrumbs[breadcrumbs.length - 1]!.name}
                </code>
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowNewFolderDialog(false)}
              disabled={creatingFolder}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={() => void createFolder()}
              disabled={!newFolderName.trim() || creatingFolder}
            >
              {creatingFolder ? "Creating…" : "Create Folder"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation dialog */}
      <Dialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{deleteTarget?.agentTool ? "Remove" : `Delete ${deleteTarget?.isFolder ? "Folder" : "File"}`}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground py-2">
            Are you sure you want to {deleteTarget?.agentTool ? "remove" : "delete"}{" "}
            <strong className="text-foreground">&ldquo;{deleteTarget?.name}&rdquo;</strong>?
            {deleteTarget?.agentTool && (
              <span className="block mt-1 text-xs">
                {deleteTarget.agentTool.kind === "library"
                  ? "It's deleted from the Library for good, and later tasks won't be given it."
                  : "Later tasks won't have it until it's downloaded again (Settings → Plugins, or when an agent asks for it)."}
              </span>
            )}
            {deleteTarget?.isFolder && (
              <span className="block mt-1 text-destructive text-xs">
                This will delete the folder and all its contents.
              </span>
            )}
            {deleteTarget?.protected && (
              <span className="flex items-center gap-1 mt-1 text-emerald-400 text-xs">
                <Shield className="size-3" />
                This item is protected from automatic cleanup, but manual deletion still removes it.
              </span>
            )}
          </p>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setDeleteTarget(null)}
              disabled={deleting}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => void deleteEntry()}
              disabled={deleting}
            >
              {deleting ? (deleteTarget?.agentTool ? "Removing…" : "Deleting…") : (deleteTarget?.agentTool ? "Remove" : "Delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk delete confirmation */}
      <Dialog open={showBulkDelete} onOpenChange={(open) => !open && setShowBulkDelete(false)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {selectionHasAgentTools ? "Remove" : "Delete"} {selectedEntries.length === 1 ? `"${selectedEntries[0]?.name}"` : `${selectedEntries.length} items`}?
            </DialogTitle>
          </DialogHeader>
          <div className="text-sm text-muted-foreground py-2 space-y-1">
            {selectedEntries.some((e) => e.isFolder) && (
              <p className="text-destructive text-xs">Folders are deleted with everything inside them.</p>
            )}
            {selectedEntries.some((e) => e.protected) && (
              <p className="flex items-center gap-1 text-emerald-400 text-xs">
                <Shield className="size-3" />
                Some are protected from automatic cleanup, but deleting them here still removes them.
              </p>
            )}
            <p>This can&apos;t be undone.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setShowBulkDelete(false)} disabled={bulkBusy}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={bulkBusy || selectedEntries.length === 0}
              onClick={async () => {
                if (await bulkAction("delete", selectedIds)) setShowBulkDelete(false);
              }}
            >
              {bulkBusy ? "Deleting…" : "Delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Move-to dialog */}
      <Dialog open={showMoveDialog} onOpenChange={setShowMoveDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              Move {selectedEntries.length === 1 ? `"${selectedEntries[0]?.name}"` : `${selectedEntries.length} items`} to…
            </DialogTitle>
          </DialogHeader>
          <div className="max-h-80 max-sm:max-h-[45dvh] overflow-y-auto rounded-md border border-border py-1">
            <MoveTargetRow
              label="Files"
              icon={<Home className="size-3.5" />}
              depth={0}
              active={moveDestination === null}
              disabled={false}
              onPick={() => setMoveDestination(null)}
            />
            <MoveTargetTree
              nodes={folderTree}
              depth={1}
              excluded={new Set(selectedIds)}
              destination={moveDestination}
              onPick={setMoveDestination}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setShowMoveDialog(false)} disabled={bulkBusy}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={bulkBusy || selectedEntries.length === 0}
              onClick={async () => {
                if (await bulkAction("move", selectedIds, moveDestination)) setShowMoveDialog(false);
              }}
            >
              {bulkBusy ? "Moving…" : "Move"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function MoveTargetRow({ label, icon, depth, active, disabled, onPick }: {
  label: string;
  icon: React.ReactNode;
  depth: number;
  active: boolean;
  disabled: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPick}
      style={{ paddingLeft: 12 + depth * 16 }}
      className={cn(
        "w-full flex items-center gap-2 pr-3 py-1.5 touch:py-3 text-sm text-left transition-colors",
        active ? "bg-blue-500/15 text-foreground" : "hover:bg-muted",
        disabled && "opacity-40 cursor-not-allowed hover:bg-transparent",
      )}
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );
}

/** Destination picker for "Move to…": the folder tree, minus the selection itself (and
 *  anything inside it). "Task outputs" is shown for its children but can't be picked. */
function MoveTargetTree({ nodes, depth, excluded, destination, onPick }: {
  nodes: FolderNode[];
  depth: number;
  excluded: Set<string>;
  destination: string | null;
  onPick: (id: string) => void;
}) {
  return (
    <>
      {nodes.map((node) => {
        if (excluded.has(node.id) || node.id === AGENT_TOOLS_FOLDER_ID) return null;
        return (
          <div key={node.id}>
            <MoveTargetRow
              label={node.name}
              icon={<Folder className="size-3.5 text-amber-400" />}
              depth={depth}
              active={destination === node.id}
              disabled={isVirtualFolderId(node.id)}
              onPick={() => onPick(node.id)}
            />
            <MoveTargetTree nodes={node.children} depth={depth + 1} excluded={excluded} destination={destination} onPick={onPick} />
          </div>
        );
      })}
    </>
  );
}
