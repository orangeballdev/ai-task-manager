"use client";

import { useState, useEffect, use } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, ChevronRight, Edit2, Save, Trash2, X, Eye, Code, Download, Maximize2, Minimize2, ListPlus, Shield, ShieldOff, Settings2, ExternalLink } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { LocalDateTime } from "@/components/LocalDateTime";
import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm-dialog";
import { FileContentView } from "@/components/FileContentView";
import { getFileIcon, getFileExt } from "@/lib/file-icons";
import { VideoPlayer } from "@/components/VideoPlayer";
import { contentTypeFor, formatBytes } from "@/lib/storage";
import { htmlPreviewMode, HTML_PREVIEW_MAX_BYTES } from "@/lib/html-preview";
import type { AgentToolInfo } from "@/lib/file-tree";

interface FileRecord {
  id: string;
  name: string;
  isFolder: boolean;
  content: string | null;
  mimeType: string | null;
  size: number | null;
  taskId: string | null;
  task: { id: string; title: string } | null;
  parentId: string | null;
  protected: boolean;
  createdAt: string;
  updatedAt: string;
  /** The access before this one (opening this page records a new one) — src/lib/file-access.ts. */
  lastAccessedAt?: string | null;
  lastAccessedBy?: string | null;
  /** Files → Agent tools files (Library files, approved downloads): open/download/remove only. */
  agentTool?: AgentToolInfo;
}

interface Breadcrumb {
  id: string;
  name: string;
}

export default function FileDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const [file, setFile] = useState<FileRecord | null>(null);
  const [breadcrumbs, setBreadcrumbs] = useState<Breadcrumb[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const isBinary = file !== null && !file.isFolder && file.content === null;
  const tool = file?.agentTool ?? null;
  // The id goes in URLs; Agent tools ids contain colons.
  const fileUrl = `/api/files/${encodeURIComponent(id)}`;
  // Older rows can lack a MIME type, so fall back to the extension.
  const mediaType = file ? (file.mimeType && file.mimeType !== "application/octet-stream" ? file.mimeType : contentTypeFor(file.name)) : "";
  const isImage = isBinary && mediaType.startsWith("image/");
  const isVideo = isBinary && mediaType.startsWith("video/");
  const isAudio = isBinary && mediaType.startsWith("audio/");
  const isPdf = isBinary && mediaType === "application/pdf";
  // HTML from any task/workload previews in FileContentView's sandboxed viewer. Large pages
  // (over the 2 MB inline-text limit, e.g. base64 images) are stored on disk, so fetch them.
  const htmlMode = file && !file.isFolder ? htmlPreviewMode(file) : null;
  const [fetchedHtml, setFetchedHtml] = useState<{ id: string; content: string | null; error: string | null } | null>(null);
  // The browser couldn't decode it (e.g. a HEVC/ProRes .mov in Chrome): offer the download.
  const [playbackFailed, setPlaybackFailed] = useState(false);

  // View state: "rendered" | "raw"
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");
  const [fullscreen, setFullscreen] = useState(false);
  // Edit state
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState("");
  const [editContent, setEditContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    fetch(`/api/files/${encodeURIComponent(id)}`)
      .then((r) => {
        if (r.status === 404) { setNotFound(true); return null; }
        return r.json() as Promise<FileRecord>;
      })
      .then((data) => {
        if (data) {
          if (data.isFolder) {
            // Folders don't have their own detail view — hand off to the file
            // browser, opened directly to this folder's contents.
            router.replace(`/files?folder=${encodeURIComponent(data.id)}`);
            return;
          }
          setFile(data);
          if (data.parentId) {
            fetch(`/api/files?parentId=${encodeURIComponent(data.parentId)}`)
              .then((r) => r.json() as Promise<{ breadcrumbs: Breadcrumb[] }>)
              .then((d) => setBreadcrumbs(d.breadcrumbs))
              .catch(() => {});
          } else {
            setBreadcrumbs([]);
          }
        }
      })
      .catch(() => toast.error("Failed to load file"))
      .finally(() => setLoading(false));
  }, [id, router]);

  const loadedFileId = file?.id ?? null;
  useEffect(() => {
    if (htmlMode !== "fetch" || !loadedFileId) return;
    const controller = new AbortController();
    const fileId = loadedFileId;
    fetch(`${fileUrl}/download?inline=1`, { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const text = await r.text();
        setFetchedHtml({ id: fileId, content: text, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setFetchedHtml({ id: fileId, content: null, error: err instanceof Error ? err.message : String(err) });
      });
    return () => controller.abort();
  }, [htmlMode, loadedFileId, fileUrl]);

  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape" && fullscreen) setFullscreen(false);
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [fullscreen]);

  function startEditing() {
    if (!file || isBinary) return;
    setEditName(file.name);
    setEditContent(file.content ?? "");
    setEditing(true);
  }

  function cancelEditing() {
    setEditing(false);
    setEditName("");
    setEditContent("");
  }

  async function saveFile() {
    if (!file) return;
    setSaving(true);
    try {
      const res = await fetch(fileUrl, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: editName.trim() || file.name, content: editContent }),
      });
      if (!res.ok) throw new Error("Save failed");
      const updated = await res.json() as FileRecord;
      setFile(updated);
      setEditing(false);
      setViewMode("rendered");
      toast.success("File saved");
    } catch {
      toast.error("Failed to save file");
    } finally {
      setSaving(false);
    }
  }

  function downloadFile() {
    if (!file) return;
    if (isBinary) {
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- an API route that sends the file as a download, not a page
      window.location.href = `${fileUrl}/download`;
      return;
    }
    // Extension-less (legacy) files are rendered as markdown, so download them as .md.
    const downloadName = getFileExt(file.name) ? file.name : `${file.name}.md`;
    const blob = new Blob([file.content ?? ""], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = downloadName;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function toggleProtect() {
    if (!file) return;
    const nextProtected = !file.protected;
    try {
      const res = await fetch(fileUrl, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ protected: nextProtected }),
      });
      if (!res.ok) throw new Error("Failed to update");
      const updated = await res.json() as FileRecord;
      setFile(updated);
      toast.success(nextProtected ? "Protected from automatic cleanup" : "No longer protected");
    } catch {
      toast.error("Failed to update protection");
    }
  }

  async function deleteFile() {
    if (!file) return;
    const ok = await confirm(tool ? {
      title: `Remove ${file.name}?`,
      description: tool.kind === "library"
        ? "It's deleted from the Library for good, and later tasks won't be given it."
        : "Later tasks won't have it. An agent that needs it again will ask for it, and you can approve it then.",
      confirmLabel: "Remove",
      variant: "destructive",
    } : {
      title: "Delete file",
      description: `Delete "${file.name}"? This cannot be undone.`,
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!ok) return;
    setDeleting(true);
    try {
      const res = await fetch(fileUrl, { method: "DELETE" });
      if (!res.ok) throw new Error("Delete failed");
      toast.success(tool ? `Removed ${file.name}` : "File deleted");
      router.push(file.parentId ? `/files?folder=${encodeURIComponent(file.parentId)}` : "/files");
    } catch {
      toast.error("Failed to delete file");
      setDeleting(false);
    }
  }

  if (loading) {
    return (
      <div className="w-full">
        <p className="text-muted-foreground text-sm">Loading…</p>
      </div>
    );
  }

  if (notFound || !file) {
    return (
      <div className="w-full">
        <Link href="/files" className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-6 w-fit transition-colors">
          <ArrowLeft size={14} /> Back to Files
        </Link>
        <p className="text-muted-foreground">File not found.</p>
      </div>
    );
  }

  return (
    <div className="w-full flex flex-col gap-4">
      {/* Header */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-1 text-sm flex-wrap w-fit">
          <Link
            href={file.parentId ? `/files?folder=${encodeURIComponent(file.parentId)}` : "/files"}
            className="flex items-center gap-1.5 text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowLeft size={14} /> Files
          </Link>
          {breadcrumbs.map((crumb) => (
            <span key={crumb.id} className="flex items-center gap-1">
              <ChevronRight className="size-3.5 text-muted-foreground/50" />
              <Link
                href={`/files?folder=${encodeURIComponent(crumb.id)}`}
                className="text-muted-foreground hover:text-foreground transition-colors"
              >
                {crumb.name}
              </Link>
            </span>
          ))}
        </div>
        {/* File name: always on its own full-width line */}
        {editing ? (
          <Input
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            className="text-xl touch:!text-xl font-bold h-auto py-1 border-0 border-b border-border rounded-none px-0 focus-visible:ring-0 focus-visible:border-primary"
            placeholder="File name"
            autoFocus
          />
        ) : (
          <div className="flex items-center gap-2.5 min-w-0 w-full">
            {getFileIcon({ name: file.name, ext: getFileExt(file.name) || "md" }, "size-6")}
            <h1 className="text-2xl font-bold truncate">{file.name}</h1>
          </div>
        )}

        {/* Metadata: full width, independent of the action buttons */}
        {!editing && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground flex-wrap w-full">
            {file.task ? (
              <Link href={`/tasks/${file.task.id}`} className="hover:text-foreground transition-colors">
                ↳ {file.task.title}
              </Link>
            ) : !tool && file.taskId === null && (
              <span className="italic">Task deleted</span>
            )}
            {tool ? (
              <span className="whitespace-pre-line">{tool.description}</span>
            ) : (
              <>
                <span className="text-muted-foreground/40">·</span>
                <span>Updated <LocalDateTime iso={file.updatedAt} /></span>
                <span className="text-muted-foreground/40">·</span>
                <span>Created <LocalDateTime iso={file.createdAt} /></span>
              </>
            )}
            {!file.isFolder && (
              <>
                <span className="text-muted-foreground/40">·</span>
                <span>
                  {file.lastAccessedAt ? (
                    <>Last accessed <LocalDateTime iso={file.lastAccessedAt} /> by {file.lastAccessedBy === "agent" ? "an agent" : "a user"}</>
                  ) : (
                    "Not accessed before"
                  )}
                </span>
              </>
            )}
            {file.protected && (
              <>
                <span className="text-muted-foreground/40">·</span>
                <span className="flex items-center gap-1 text-emerald-400" title="Exempt from automatic file cleanup">
                  <Shield className="size-3 fill-current" />
                  Protected
                </span>
              </>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="flex flex-wrap items-center justify-end gap-2 self-end">
          {!editing ? (
            <>
              {tool?.manage && (
                <Link href={tool.manage.href} className="contents">
                  <Button variant="outline" size="sm">
                    <Settings2 size={14} />
                    {tool.manage.label}
                  </Button>
                </Link>
              )}
              {!isBinary && !tool && (
                <Link href={`/tasks/new?fromFile=${file.id}`} className="contents">
                  <Button variant="outline" size="sm">
                    <ListPlus size={14} />
                    Create Task
                  </Button>
                </Link>
              )}
              <Button variant="outline" size="sm" onClick={downloadFile}>
                <Download size={14} />
                Download
              </Button>
              {!isBinary && !tool && (
                <Button variant="outline" size="sm" onClick={startEditing}>
                  <Edit2 size={14} />
                  Edit
                </Button>
              )}
              {!tool && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void toggleProtect()}
                  className={file.protected ? "text-emerald-400 hover:text-emerald-300" : undefined}
                >
                  {file.protected ? <Shield size={14} className="fill-current" /> : <ShieldOff size={14} />}
                  {file.protected ? "Unprotect" : "Protect"}
                </Button>
              )}
              {(!tool || tool.removable) && (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => void deleteFile()}
                  disabled={deleting}
                >
                  <Trash2 size={14} />
                  {tool ? (deleting ? "Removing…" : "Remove") : (deleting ? "Deleting…" : "Delete")}
                </Button>
              )}
            </>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={cancelEditing} disabled={saving}>
                <X size={14} />
                Cancel
              </Button>
              <Button size="sm" onClick={() => void saveFile()} disabled={saving}>
                <Save size={14} />
                {saving ? "Saving…" : "Save"}
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Content area */}
      <div
        className={
          fullscreen
            ? "fixed inset-0 z-50 bg-background flex flex-col p-[env(safe-area-inset-top)_env(safe-area-inset-right)_env(safe-area-inset-bottom)_env(safe-area-inset-left)]"
            : "border border-border rounded-lg overflow-hidden"
        }
      >
        {isBinary && htmlMode === "fetch" && fetchedHtml?.id === file.id && fetchedHtml.content !== null ? (
          <FileContentView
            content={fetchedHtml.content}
            fileName={file.name}
            ext="html"
            showLabel={false}
          />
        ) : isBinary && htmlMode !== null ? (
          <div className="flex flex-col items-center gap-3 p-12 text-center text-muted-foreground">
            {getFileIcon({ name: file.name, ext: getFileExt(file.name) || "html" }, "size-10")}
            <p className="text-sm">
              {htmlMode === "too-large"
                ? `This HTML file is ${formatBytes(file.size ?? 0)}, over the ${formatBytes(HTML_PREVIEW_MAX_BYTES)} preview limit.`
                : fetchedHtml?.id === file.id && fetchedHtml.error
                  ? `Couldn't load this HTML file for preview (${fetchedHtml.error}).`
                  : "Loading preview…"}
            </p>
            {(htmlMode === "too-large" || (fetchedHtml?.id === file.id && fetchedHtml.error)) && (
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={downloadFile}>
                  <Download size={14} />
                  Download
                </Button>
                <a href={`${fileUrl}/download?inline=1`} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
                  <ExternalLink size={14} />
                  Open in new tab
                </a>
              </div>
            )}
          </div>
        ) : isBinary ? (
          isImage ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={`${fileUrl}/download`}
              alt={file.name}
              className="max-w-full max-h-[700px] mx-auto"
            />
          ) : isPdf ? (
            // The browser's built-in PDF viewer (page nav, zoom, search, print).
            <iframe
              src={`${fileUrl}/download?inline=1`}
              title={file.name}
              className="w-full h-[80dvh] min-h-[500px] max-md:min-h-0 border-0 block"
            />
          ) : (isVideo || isAudio) && !playbackFailed ? (
            <div className="bg-black flex justify-center">
              {isVideo ? (
                <VideoPlayer src={`${fileUrl}/download?inline=1`} className="max-w-full max-h-[700px]" onError={() => setPlaybackFailed(true)} />
              ) : (
                <audio controls preload="metadata" src={`${fileUrl}/download?inline=1`} className="w-full p-4" onError={() => setPlaybackFailed(true)} />
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 p-12 text-center text-muted-foreground">
              {getFileIcon({ name: file.name, ext: getFileExt(file.name) }, "size-10")}
              <p className="text-sm">{playbackFailed ? "Your browser can't play this file's format." : "Preview isn't available for this file type."}</p>
              <Button variant="outline" size="sm" onClick={downloadFile}>
                <Download size={14} />
                Download to view
              </Button>
            </div>
          )
        ) : editing ? (
          <Textarea
            value={editContent}
            onChange={(e) => setEditContent(e.target.value)}
            className="min-h-[500px] font-mono text-sm resize-none rounded-none border-0 focus-visible:ring-0"
            placeholder="Markdown content…"
          />
        ) : (
          <>
            {/* View toggle + fullscreen, on a single row */}
            <div className="flex items-center justify-between gap-1 px-3 py-2 border-b border-border bg-muted/30">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setViewMode("rendered")}
                  className={`flex items-center gap-1.5 px-3 py-1 touch:py-2.5 rounded-md text-xs font-medium transition-colors ${
                    viewMode === "rendered"
                      ? "bg-background text-foreground shadow-sm border border-border"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Eye size={12} />
                  Rendered
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("raw")}
                  className={`flex items-center gap-1.5 px-3 py-1 touch:py-2.5 rounded-md text-xs font-medium transition-colors ${
                    viewMode === "raw"
                      ? "bg-background text-foreground shadow-sm border border-border"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Code size={12} />
                  Raw
                </button>
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 w-7 p-0 shrink-0"
                onClick={() => setFullscreen((f) => !f)}
                title={fullscreen ? "Exit fullscreen" : "Fullscreen"}
              >
                {fullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              </Button>
            </div>

            <div className={fullscreen ? "flex-1 overflow-auto" : undefined}>
              {viewMode === "rendered" ? (
                <FileContentView
                  content={file.content ?? ""}
                  fileName={file.name}
                  markdownFallback
                  showLabel={false}
                  fullscreenProps={{ hideToolbar: true, fullscreen, onFullscreenChange: setFullscreen }}
                />
              ) : (
                <pre
                  className={
                    fullscreen
                      ? "p-6 text-sm font-mono text-foreground/90 whitespace-pre-wrap break-words overflow-auto h-full"
                      : "p-6 text-sm font-mono text-foreground/90 whitespace-pre-wrap break-words overflow-auto max-h-[700px]"
                  }
                >
                  {file.content ?? ""}
                </pre>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
