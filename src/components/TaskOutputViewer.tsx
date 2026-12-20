"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  Maximize2,
  Package,
  RefreshCw,
  X,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { MarkdownRenderer } from "@/components/MarkdownRenderer";
import { CsvRenderer } from "@/components/CsvRenderer";
import { VideoPlayer } from "@/components/VideoPlayer";
import { getFileIcon } from "@/lib/file-icons";
import { getFileKindLabel } from "@/lib/file-kinds";
import { formatBytes } from "@/lib/storage";
import { HTML_PREVIEW_MAX_BYTES } from "@/lib/html-preview";
import {
  JSON_HIGHLIGHT_MAX_CHARS,
  TEXT_PREVIEW_MAX_BYTES,
  ancestorFolders,
  buildOutputTree,
  formatJsonPreview,
  isActiveTaskStatus,
  isTextPreview,
  outputFolderLinks,
  outputPreviewKind,
  tokenizeJson,
  truncateText,
  type JsonTokenKind,
  type OutputPreviewKind,
  type OutputTreeNode,
  type OutputViewerFile,
  type OutputViewerListing,
} from "@/lib/task-output-viewer";

/** How often the listing is re-read while the agent is running. */
const POLL_MS = 10_000;

const LOCATION_LABEL: Record<OutputViewerFile["location"], string> = {
  files: "Saved in Files",
  workspace: "Live workspace",
  remote: "Remote storage",
};

/**
 * The task page's embedded output-files viewer (right-hand column, under Details): a compact
 * tree of the task's output folder, and an inline preview of the selected file that can be
 * expanded into a large dialog. Renders nothing while the task has no output files; re-reads
 * the listing when the task's status changes and every few seconds while it's running.
 */
export function TaskOutputViewer({
  taskId,
  status,
  initial,
}: {
  taskId: string;
  status: string;
  initial: OutputViewerListing | null;
}) {
  const [listing, setListing] = useState<OutputViewerListing | null>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [openFolders, setOpenFolders] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState(false);

  // A server refresh (router.refresh() on a status change) hands us a new listing.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: sync local state when the page passes a new listing
    if (initial) setListing(initial);
  }, [initial]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/output-files`, { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data as { error?: string } | null)?.error ?? `Couldn't load the output files (${res.status})`);
      setListing(data as OutputViewerListing);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load the output files");
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  // Re-read on status changes (e.g. the run finished and its output was saved to Files) and
  // poll while the agent may be writing to output/.
  // The first run skips the fetch when the server already rendered a listing.
  const skipNextFetch = useRef(initial !== null);
  useEffect(() => {
    if (skipNextFetch.current) skipNextFetch.current = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refresh() is async; it only sets state around the fetch
    else void refresh();
    if (status !== "running") return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [status, refresh]);

  const files = useMemo(() => listing?.files ?? [], [listing]);
  const tree = useMemo(() => buildOutputTree(files), [files]);
  const selected = selectedPath ? files.find((f) => f.path === selectedPath) ?? null : null;

  // Small outputs open fully; bigger trees start collapsed to their top level.
  const initialised = useRef(false);
  useEffect(() => {
    if (initialised.current || files.length === 0) return;
    initialised.current = true;
    if (files.length <= 12) {
      const all = new Set<string>();
      for (const f of files) for (const a of ancestorFolders(f.path)) all.add(a);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-off: expand a small tree once its first listing arrives
      setOpenFolders(all);
    }
    // A single file is previewed straight away.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-off, as above
    if (files.length === 1) setSelectedPath(files[0]!.path);
  }, [files]);

  // Hidden until the task has output files (the listing keeps refreshing in the background).
  if (files.length === 0) return null;

  const links = outputFolderLinks(taskId, listing ?? { source: null, folderId: null });
  const toggleFolder = (p: string) =>
    setOpenFolders((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });

  return (
    <section
      className="rounded-xl border border-border bg-card text-card-foreground shadow-sm min-w-0 sm:col-span-2 lg:col-span-1"
      aria-label="Output files"
    >
      <div className="flex items-center gap-2 px-4 pt-3.5 pb-2">
        <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground mr-auto min-w-0">
          <Package className="size-4 shrink-0" />
          <span className="truncate">Output files</span>
          <span className="font-normal normal-case tracking-normal tabular-nums">({files.length}{listing?.truncated ? "+" : ""})</span>
        </h2>
        {listing?.source === "workspace" && isActiveTaskStatus(status) && (
          <span className="text-[10px] uppercase tracking-wide text-sky-400 border border-sky-500/30 bg-sky-500/5 rounded px-1.5 py-0.5" title="Files the agent has written so far">
            Live
          </span>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={() => void refresh()}
          disabled={loading}
          title="Refresh the file list"
          aria-label="Refresh the file list"
        >
          <RefreshCw className={loading ? "animate-spin" : undefined} />
        </Button>
      </div>

      <div className="px-4 pb-4 flex flex-col gap-2.5">
        {error && (
          <p className="flex items-start gap-1.5 text-xs text-destructive">
            <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </p>
        )}

        <div className="max-h-56 overflow-auto rounded-md border border-border bg-muted/20 py-1" role="tree" aria-label="Output folder">
          <TreeNodes
            nodes={tree}
            depth={0}
            openFolders={openFolders}
            selectedPath={selectedPath}
            onToggle={toggleFolder}
            onSelect={(p) => {
              setExpanded(false);
              setSelectedPath((cur) => (cur === p ? null : p));
            }}
          />
        </div>
        {listing?.truncated && (
          <p className="text-xs text-muted-foreground">Only the first {files.length} files are listed — browse the workspace for the rest.</p>
        )}

        {selected && (
          <div className="rounded-md border border-border overflow-hidden">
            <div className="flex items-center gap-1 border-b border-border bg-muted/30 pl-2.5 pr-1 py-1">
              <span className="min-w-0 flex-1 truncate text-xs font-medium" title={selected.path}>{selected.name}</span>
              <Button variant="ghost" size="icon-xs" onClick={() => setExpanded(true)} title="Expand preview" aria-label="Expand preview">
                <Maximize2 />
              </Button>
              <a
                href={selected.downloadUrl}
                download={selected.name}
                className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
                title="Download"
                aria-label={`Download ${selected.name}`}
              >
                <Download />
              </a>
              <Button variant="ghost" size="icon-xs" onClick={() => setSelectedPath(null)} title="Close preview" aria-label="Close preview">
                <X />
              </Button>
            </div>
            <FilePreview key={selected.url} file={selected} large={false} />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {links.filesHref && (
            <Link href={links.filesHref} className="inline-flex items-center gap-1 text-primary hover:underline">
              <FolderOpen className="size-3.5" />Open in Files
            </Link>
          )}
          {links.workspaceHref && (
            <Link href={links.workspaceHref} className="inline-flex items-center gap-1 text-primary hover:underline">
              <ExternalLink className="size-3.5" />Browse workspace
            </Link>
          )}
        </div>
      </div>

      <Dialog open={expanded && !!selected} onOpenChange={setExpanded}>
        <DialogContent className="!max-w-[min(96vw,80rem)] w-[96vw] h-[90vh] !p-0 flex flex-col overflow-hidden">
          {selected && (
            <>
              <div className="flex items-center gap-2 border-b border-border px-4 py-3 pr-12">
                {getFileIcon({ name: selected.name, mimeType: selected.mimeType }, "size-4")}
                <DialogTitle className="min-w-0 flex-1 truncate text-sm">{selected.path}</DialogTitle>
                <span className="text-xs text-muted-foreground tabular-nums shrink-0">{selected.size != null ? formatBytes(selected.size) : ""}</span>
                <a href={selected.downloadUrl} download={selected.name} className={buttonVariants({ variant: "outline", size: "sm" })}>
                  <Download />Download
                </a>
              </div>
              <div className="flex-1 min-h-0 overflow-auto">
                <FilePreview key={selected.url} file={selected} large />
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function TreeNodes({
  nodes,
  depth,
  openFolders,
  selectedPath,
  onToggle,
  onSelect,
}: {
  nodes: OutputTreeNode[];
  depth: number;
  openFolders: Set<string>;
  selectedPath: string | null;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
}) {
  const pad = { paddingLeft: `${0.5 + depth * 0.875}rem` };
  return (
    <>
      {nodes.map((node) => {
        if (node.type === "folder") {
          const open = openFolders.has(node.path);
          return (
            <div key={`d:${node.path}`} role="treeitem" aria-expanded={open} aria-selected={false}>
              <button
                type="button"
                onClick={() => onToggle(node.path)}
                className="flex w-full items-center gap-1.5 py-1 pr-2 text-left text-sm hover:bg-muted/60"
                style={pad}
                title={node.path}
              >
                {open ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
                {getFileIcon({ name: node.name, type: "directory" }, "size-4")}
                <span className="min-w-0 flex-1 truncate">{node.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{node.fileCount}</span>
              </button>
              {open && (
                <div role="group">
                  <TreeNodes
                    nodes={node.children}
                    depth={depth + 1}
                    openFolders={openFolders}
                    selectedPath={selectedPath}
                    onToggle={onToggle}
                    onSelect={onSelect}
                  />
                </div>
              )}
            </div>
          );
        }
        const active = selectedPath === node.path;
        return (
          <div
            key={`f:${node.path}`}
            role="treeitem"
            aria-selected={active}
            className={`group flex items-center pr-1 ${active ? "bg-primary/10" : "hover:bg-muted/60"}`}
          >
            <button
              type="button"
              onClick={() => onSelect(node.path)}
              className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pr-1 text-left text-sm"
              style={{ paddingLeft: `calc(${pad.paddingLeft} + 1.25rem)` }}
              title={node.path}
            >
              {getFileIcon({ name: node.name, mimeType: node.file.mimeType }, "size-4")}
              <span className={`min-w-0 flex-1 truncate ${active ? "text-primary font-medium" : ""}`}>{node.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{node.file.size != null ? formatBytes(node.file.size) : ""}</span>
            </button>
            <a
              href={node.file.downloadUrl}
              download={node.name}
              className={`${buttonVariants({ variant: "ghost", size: "icon-xs" })} shrink-0 opacity-60 sm:opacity-0 group-hover:opacity-100 focus-visible:opacity-100`}
              title={`Download ${node.name}`}
              aria-label={`Download ${node.name}`}
            >
              <Download />
            </a>
          </div>
        );
      })}
    </>
  );
}

type TextState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; text: string; truncated: boolean };

// Text fetched for a preview, keyed by URL + size so the inline preview and the expanded
// dialog share one download, and a file that grew (live workspace) is fetched again.
const textCache = new Map<string, Promise<{ text: string; truncated: boolean }>>();
const TEXT_CACHE_MAX = 20;

function fetchPreviewText(file: OutputViewerFile, kind: OutputPreviewKind): Promise<{ text: string; truncated: boolean }> {
  const key = `${file.url}|${file.size ?? ""}`;
  const cached = textCache.get(key);
  if (cached) return cached;
  // HTML is rendered whole (a cut page breaks), up to the same cap as the Files preview.
  const max = kind === "html" ? HTML_PREVIEW_MAX_BYTES : TEXT_PREVIEW_MAX_BYTES;
  const promise = (async () => {
    const res = await fetch(file.url, { headers: { Range: `bytes=0-${max - 1}` }, cache: "no-store" });
    // An empty file can't satisfy any range.
    if (res.status === 416) return { text: "", truncated: false };
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error((data as { error?: string } | null)?.error ?? `Couldn't load the file (${res.status})`);
    }
    const raw = await res.text();
    // Extension-less files are tried as text; a NUL byte means it's really binary.
    if (raw.slice(0, 8000).includes("\u0000")) throw new Error("This looks like a binary file, so there's no preview.");
    const cut = truncateText(raw, max);
    // Disk files answer the range (206, "bytes 0-N/total"); small DB-stored ones come whole.
    const total = Number(/\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1] ?? file.size ?? 0);
    const truncated = cut.truncated || total > max;
    return { text: truncated ? cut.text.replace(/�+$/, "") : cut.text, truncated };
  })();
  promise.catch(() => textCache.delete(key));
  textCache.set(key, promise);
  if (textCache.size > TEXT_CACHE_MAX) textCache.delete(textCache.keys().next().value!);
  return promise;
}

function usePreviewText(file: OutputViewerFile, kind: OutputPreviewKind, enabled: boolean): TextState {
  // The result is stored with the key it was fetched for, so a different/updated file reads
  // as "loading" until its own text arrives — no synchronous reset inside the effect.
  const key = `${file.url}|${file.size ?? ""}`;
  const [result, setResult] = useState<{ key: string; state: TextState } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetchPreviewText(file, kind).then(
      (r) => {
        if (!cancelled) setResult({ key, state: { status: "ready", ...r } });
      },
      (err) => {
        if (!cancelled) setResult({ key, state: { status: "error", message: err instanceof Error ? err.message : "Couldn't load the file" } });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [file, kind, enabled, key]);
  return result && result.key === key ? result.state : { status: "loading" };
}

function FilePreview({ file, large }: { file: OutputViewerFile; large: boolean }) {
  const kind = outputPreviewKind(file.name, file.mimeType);
  const htmlTooBig = kind === "html" && file.size != null && file.size > HTML_PREVIEW_MAX_BYTES;
  const needsText = isTextPreview(kind) && !htmlTooBig;
  const text = usePreviewText(file, kind, needsText);
  // Reset per file by the caller's `key`.
  const [mediaFailed, setMediaFailed] = useState(false);

  const box = large ? "min-h-full" : "max-h-72 overflow-auto";
  const frameHeight = large ? "h-full min-h-[70vh]" : "h-64";

  if (kind === "binary" || htmlTooBig || mediaFailed) {
    return (
      <FileInfo
        file={file}
        note={
          htmlTooBig
            ? "This page is too large to preview here."
            : mediaFailed
              ? "Your browser can't play or show this file."
              : "No preview for this file type."
        }
      />
    );
  }

  if (kind === "image") {
    return (
      <div className={`flex items-center justify-center bg-[repeating-conic-gradient(var(--color-muted)_0_25%,transparent_0_50%)] bg-[length:16px_16px] ${large ? "h-full p-4" : "p-2"}`}>
        {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary task output, not an optimisable asset */}
        <img
          src={file.url}
          alt={file.name}
          onError={() => setMediaFailed(true)}
          className={large ? "max-h-full max-w-full object-contain" : "max-h-64 max-w-full object-contain"}
        />
      </div>
    );
  }
  if (kind === "video") {
    return (
      <div className={large ? "flex h-full items-center justify-center bg-black" : "bg-black"}>
        <VideoPlayer src={file.url} onError={() => setMediaFailed(true)} className={large ? "max-h-full w-full" : "max-h-64 w-full bg-black"} />
      </div>
    );
  }
  if (kind === "audio") {
    return (
      <div className="p-3">
        <audio controls preload="metadata" src={file.url} onError={() => setMediaFailed(true)} className="w-full" />
      </div>
    );
  }
  if (kind === "pdf") {
    return <iframe src={file.url} title={file.name} className={`w-full border-0 bg-white ${frameHeight}`} />;
  }

  if (text.status === "loading") {
    return (
      <div className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />Loading preview…
      </div>
    );
  }
  if (text.status === "error") {
    return <FileInfo file={file} note={text.message} tone="error" />;
  }

  const notice = text.truncated && kind !== "html" ? (
    <p className="border-b border-amber-500/30 bg-amber-500/5 px-3 py-1.5 text-xs text-amber-500">
      Showing the first {formatBytes(TEXT_PREVIEW_MAX_BYTES)}
      {file.size != null ? ` of ${formatBytes(file.size)}` : ""}. Download the file to see all of it.
    </p>
  ) : null;

  if (kind === "html") {
    return (
      // `allow-scripts` lets self-contained pages run their own JS; without
      // `allow-same-origin` the page stays isolated from the app (as in the Files preview).
      <iframe srcDoc={text.text} title={file.name} sandbox="allow-scripts" className={`w-full border-0 bg-white ${frameHeight}`} />
    );
  }

  let body: ReactNode;
  if (kind === "markdown") {
    body = <MarkdownRenderer content={text.text} className="text-sm" />;
  } else if (kind === "csv") {
    body = <CsvRenderer content={text.text} />;
  } else if (kind === "json") {
    body = <JsonBlock text={text.truncated ? text.text : formatJsonPreview(text.text)} />;
  } else {
    body = (
      <pre className="text-xs font-mono leading-relaxed whitespace-pre">
        <code>{text.text}</code>
      </pre>
    );
  }
  return (
    <div className={box}>
      {notice}
      <div className={large ? "p-4 sm:p-6" : "p-3"}>{body}</div>
    </div>
  );
}

const JSON_TOKEN_CLASS: Record<JsonTokenKind, string | undefined> = {
  key: "text-sky-400",
  string: "text-emerald-400",
  number: "text-amber-400",
  literal: "text-violet-400",
  plain: undefined,
};

function JsonBlock({ text }: { text: string }) {
  const tokens = useMemo(() => (text.length <= JSON_HIGHLIGHT_MAX_CHARS ? tokenizeJson(text) : null), [text]);
  return (
    <pre className="text-xs font-mono leading-relaxed whitespace-pre">
      <code>
        {tokens
          ? tokens.map((t, i) => (t.kind === "plain" ? t.text : <span key={i} className={JSON_TOKEN_CLASS[t.kind]}>{t.text}</span>))
          : text}
      </code>
    </pre>
  );
}

function FileInfo({ file, note, tone }: { file: OutputViewerFile; note: string; tone?: "error" }) {
  return (
    <div className="flex flex-col gap-2 p-3 text-xs">
      <p className={tone === "error" ? "text-destructive" : "text-muted-foreground"}>{note}</p>
      <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1">
        <dt className="text-muted-foreground">Type</dt>
        <dd className="min-w-0 break-words">{getFileKindLabel({ name: file.name, mimeType: file.mimeType })}</dd>
        <dt className="text-muted-foreground">Size</dt>
        <dd className="tabular-nums">{file.size != null ? formatBytes(file.size) : "Unknown"}</dd>
        <dt className="text-muted-foreground">Location</dt>
        <dd>{LOCATION_LABEL[file.location]}</dd>
      </dl>
      <a href={file.downloadUrl} download={file.name} className={`${buttonVariants({ variant: "outline", size: "sm" })} self-start`}>
        <Download />Download
      </a>
    </div>
  );
}
