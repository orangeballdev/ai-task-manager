// Pure rules for the task page's embedded output-files viewer (`TaskOutputViewer`): which copy
// of a task's output to show (the saved run in Files, the live workspace `output/`, or remote
// storage), the URLs each file is previewed/downloaded through (existing endpoints only), the
// folder tree, and how each file type is previewed. I/O lives in task-output-viewer-runtime.ts.
import { getFileExt, getFileKind } from "@/lib/file-kinds";
import { isHtmlFile } from "@/lib/html-preview";

/** Where a listed file's bytes come from. */
export type OutputLocation = "files" | "workspace" | "remote";

/** How the viewer previews a file. */
export type OutputPreviewKind =
  | "markdown"
  | "csv"
  | "json"
  | "code"
  | "text"
  | "html"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "binary";

export interface OutputViewerFile {
  /** Path relative to the output folder, e.g. "variant-1/index.html". */
  path: string;
  name: string;
  size: number | null;
  mimeType: string | null;
  location: OutputLocation;
  /** Inline URL (preview, <img>/<video> src, text fetch). */
  url: string;
  /** Same file as an attachment download. */
  downloadUrl: string;
}

export interface OutputViewerListing {
  /** Which copy is listed: the newest saved run in Files, the live workspace, or remote only. */
  source: OutputLocation | null;
  /** The newest saved output folder in Files, if any (for the "Open in Files" link). */
  folderId: string | null;
  folderName: string | null;
  files: OutputViewerFile[];
  /** True when the workspace listing hit its cap and some files are not shown. */
  truncated: boolean;
}

/** Text previews read at most this much of a file; longer ones are cut with a notice. */
export const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;
/** Most files the live workspace listing returns. */
export const WORKSPACE_LIST_MAX_FILES = 500;
/** Deepest folder level the live workspace listing walks. */
export const WORKSPACE_LIST_MAX_DEPTH = 12;

/** Task statuses where the agent may still be writing to `output/`. */
const ACTIVE_STATUSES = new Set(["pending", "running", "paused", "throttled", "awaiting_approval"]);

export function isActiveTaskStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

/**
 * Which copy to show. While the task is active the live workspace is the freshest (a partial
 * publish to Files may be stale); otherwise the saved run in Files is canonical (the workspace
 * may be cleaned up), falling back to the workspace and then remote-only outputs.
 */
export function chooseOutputSource(input: {
  status: string;
  savedCount: number;
  workspaceCount: number;
  remoteCount: number;
}): OutputLocation | null {
  if (isActiveTaskStatus(input.status) && input.workspaceCount > 0) return "workspace";
  if (input.savedCount > 0) return "files";
  if (input.workspaceCount > 0) return "workspace";
  if (input.remoteCount > 0) return "remote";
  return null;
}

function encodePath(p: string): string {
  return encodeURIComponent(p);
}

/** Inline + download URLs for one file, through the existing file endpoints. */
export function outputFileUrls(
  taskId: string,
  file: { path: string; location: OutputLocation; fileId?: string | null },
): { url: string; downloadUrl: string } {
  const t = encodeURIComponent(taskId);
  if (file.location === "files" && file.fileId) {
    const base = `/api/files/${encodeURIComponent(file.fileId)}/download`;
    return { url: `${base}?inline=1`, downloadUrl: base };
  }
  if (file.location === "remote") {
    const url = `/api/tasks/${t}/remote-files?path=${encodePath(file.path)}`;
    return { url, downloadUrl: url };
  }
  const base = `/api/tasks/${t}/files/raw?path=${encodePath(`output/${file.path}`)}`;
  return { url: `${base}&inline=1`, downloadUrl: base };
}

/**
 * Links out of the viewer: the saved output folder in Files (when a run has been saved), and
 * the workspace browser's output/ folder while the live workspace is what's listed.
 */
export function outputFolderLinks(
  taskId: string,
  listing: Pick<OutputViewerListing, "source" | "folderId">,
): { filesHref: string | null; workspaceHref: string | null } {
  return {
    filesHref: listing.folderId ? `/files?folder=${encodeURIComponent(listing.folderId)}` : null,
    workspaceHref: listing.source === "workspace" ? `/tasks/${encodeURIComponent(taskId)}/files?path=output` : null,
  };
}

const CODE_LIKE = new Set(["code", "subtitles"]);

/** How to preview a file, by extension first, then MIME type. */
export function outputPreviewKind(name: string, mimeType?: string | null): OutputPreviewKind {
  const ext = getFileExt(name);
  if (isHtmlFile(name, mimeType)) return "html";
  if (ext === "csv" || ext === "tsv") return "csv";
  if (ext === "json" || ext === "jsonl" || ext === "geojson") return "json";
  if (ext === "svg") return "image";
  const kind = getFileKind({ name, ext, mimeType });
  switch (kind) {
    case "markdown":
    case "slideshow":
      return "markdown";
    case "image":
      // Browsers can't show these inline.
      return ["heic", "heif", "psd", "tif", "tiff"].includes(ext) ? "binary" : "image";
    case "video":
      return ["mkv", "avi", "wmv", "flv", "mxf", "prores", "mts", "m2ts", "3gp", "mpg", "mpeg"].includes(ext) ? "binary" : "video";
    case "audio":
      return ["aif", "aiff", "wma", "mid", "midi", "caf"].includes(ext) ? "binary" : "audio";
    case "pdf":
      return "pdf";
    case "text":
      return "text";
    case "data":
      return "code";
    default:
      if (CODE_LIKE.has(kind)) return "code";
  }
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.startsWith("text/")) return "text";
  if (mime === "application/json") return "json";
  // No extension at all (README, Makefile, LICENSE…): try it as text.
  if (ext === "" && kind === "other") return "text";
  return "binary";
}

/** Whether the preview needs the file's text (fetched, possibly truncated). */
export function isTextPreview(kind: OutputPreviewKind): boolean {
  return kind === "markdown" || kind === "csv" || kind === "json" || kind === "code" || kind === "text" || kind === "html";
}

/** Cuts `text` to `maxBytes` of UTF-8 (on a character boundary). */
export function truncateText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  // fatal: false drops a split trailing character as U+FFFD; strip it.
  const cut = new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, maxBytes)).replace(/�+$/, "");
  return { text: cut, truncated: true };
}

/** Pretty-prints JSON when it parses (JSON Lines and invalid JSON are shown as-is). */
export function formatJsonPreview(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export interface OutputTreeFolder {
  type: "folder";
  name: string;
  path: string;
  children: OutputTreeNode[];
  /** Total bytes of the files below (unknown sizes count as 0). */
  size: number;
  fileCount: number;
}

export interface OutputTreeFile {
  type: "file";
  name: string;
  path: string;
  file: OutputViewerFile;
}

export type OutputTreeNode = OutputTreeFolder | OutputTreeFile;

/** Nests a flat file list into folders: folders first, then files, each sorted by name. */
export function buildOutputTree(files: OutputViewerFile[]): OutputTreeNode[] {
  const root: OutputTreeFolder = { type: "folder", name: "", path: "", children: [], size: 0, fileCount: 0 };
  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let folder = root;
    const chain: OutputTreeFolder[] = [root];
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join("/");
      let next = folder.children.find((c): c is OutputTreeFolder => c.type === "folder" && c.name === parts[i]);
      if (!next) {
        next = { type: "folder", name: parts[i]!, path, children: [], size: 0, fileCount: 0 };
        folder.children.push(next);
      }
      folder = next;
      chain.push(folder);
    }
    folder.children.push({ type: "file", name: parts[parts.length - 1]!, path: parts.join("/"), file });
    for (const f of chain) {
      f.size += file.size ?? 0;
      f.fileCount += 1;
    }
  }
  const sort = (nodes: OutputTreeNode[]) => {
    nodes.sort((a, b) => (a.type !== b.type ? (a.type === "folder" ? -1 : 1) : a.name.localeCompare(b.name)));
    for (const n of nodes) if (n.type === "folder") sort(n.children);
  };
  sort(root.children);
  return root.children;
}

/** Folder paths to open initially: every ancestor of `path` (so a selected file is visible). */
export function ancestorFolders(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

export type JsonTokenKind = "key" | "string" | "number" | "literal" | "plain";

/** Above this many characters JSON is shown without highlighting (keeps the preview snappy). */
export const JSON_HIGHLIGHT_MAX_CHARS = 200_000;

const JSON_TOKEN_RE = /("(?:\\.|[^"\\\n])*")(\s*:)?|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false|null)\b/g;

/**
 * Splits JSON text into coloured tokens (keys, strings, numbers, true/false/null); everything
 * else is "plain". Joining the tokens' text gives back the input exactly.
 */
export function tokenizeJson(text: string): { kind: JsonTokenKind; text: string }[] {
  const out: { kind: JsonTokenKind; text: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(JSON_TOKEN_RE)) {
    const start = m.index ?? 0;
    if (start > last) out.push({ kind: "plain", text: text.slice(last, start) });
    if (m[1] !== undefined) {
      out.push({ kind: m[2] !== undefined ? "key" : "string", text: m[1] });
      if (m[2] !== undefined) out.push({ kind: "plain", text: m[2] });
    } else if (m[3] !== undefined) {
      out.push({ kind: "number", text: m[3] });
    } else {
      out.push({ kind: "literal", text: m[4]! });
    }
    last = start + m[0].length;
  }
  if (last < text.length) out.push({ kind: "plain", text: text.slice(last) });
  return out;
}
