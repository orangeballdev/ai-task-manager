// Signed, short-lived download links for task output files — the pure half (no DB, no fs),
// unit-tested in src/lib/__tests__/download-links.test.ts. The runtime half is
// src/lib/download-links-runtime.ts, and the links are served by
// src/app/api/v1/downloads/[token]/route.ts.
//
// MCP responses are JSON text, so an MCP client can't receive a video or a zip through a
// tool result. Instead get_download_url hands back a URL the client fetches with curl:
//   - remote outputs (S3)  → a presigned S3 URL (the bucket serves the bytes);
//   - local outputs        → /api/v1/downloads/<token>, where the token is an HMAC-signed,
//     expiring reference to one Files-section row or one workspace file. It's stateless
//     (nothing stored per link) and grants exactly that one file until it expires.
import { createHmac, timingSafeEqual } from "crypto";
import { formatBytes } from "./storage";

/** How long a download link works. */
export const DOWNLOAD_LINK_TTL_MS = 60 * 60 * 1000;
/** Same lifetime for presigned S3 URLs, in seconds. */
export const DOWNLOAD_LINK_TTL_SECONDS = DOWNLOAD_LINK_TTL_MS / 1000;
/** Setting row holding the HMAC key; generated on first use. */
export const DOWNLOAD_SECRET_SETTING_KEY = "download_link_secret";

/** What a local download link points at. */
export type DownloadTarget =
  | { kind: "file"; fileId: string }
  | { kind: "workspace"; taskId: string; path: string };

interface TokenPayload {
  k: "f" | "w";
  f?: string;
  t?: string;
  p?: string;
  /** Expiry, epoch ms. */
  e: number;
}

function sign(body: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(body).digest();
}

export function signDownloadToken(target: DownloadTarget, secret: string, expiresAt: number): string {
  const payload: TokenPayload =
    target.kind === "file" ? { k: "f", f: target.fileId, e: expiresAt } : { k: "w", t: target.taskId, p: target.path, e: expiresAt };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body, secret).toString("base64url")}`;
}

/** The target a token grants, or null when it's malformed, tampered with or expired. */
export function verifyDownloadToken(token: string, secret: string, now: number = Date.now()): DownloadTarget | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  let given: Buffer;
  try {
    given = Buffer.from(token.slice(dot + 1), "base64url");
  } catch {
    return null;
  }
  const expected = sign(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let payload: TokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!payload || typeof payload.e !== "number" || payload.e <= now) return null;
  if (payload.k === "f" && typeof payload.f === "string" && payload.f) return { kind: "file", fileId: payload.f };
  if (payload.k === "w" && typeof payload.t === "string" && payload.t && typeof payload.p === "string" && payload.p) {
    return { kind: "workspace", taskId: payload.t, path: payload.p };
  }
  return null;
}

/**
 * A path as a caller may give it — "output/report.md", "./report.md", "report.md" — reduced
 * to the form saved outputs and remote outputs use: relative to the task's output/ folder.
 */
export function outputRelativePath(p: string): string {
  let s = p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (s === "output") return "";
  if (s.startsWith("output/")) s = s.slice("output/".length);
  return s.replace(/\/+$/, "");
}

/** A Files-section row, as much of it as building paths needs. */
export interface SavedFileRow {
  id: string;
  parentId: string | null;
  name: string;
  isFolder: boolean;
  size: number | null;
  mimeType: string | null;
  createdAt: Date;
}

export interface SavedOutputFile {
  fileId: string;
  /** Path relative to the output folder, e.g. "variant-1/index.html". */
  path: string;
  size: number | null;
  mimeType: string | null;
}

/** The newest top-level output folder among a task's Files rows (each run saves a new version). */
export function latestOutputFolder(rows: SavedFileRow[]): SavedFileRow | null {
  const roots = rows.filter((r) => r.isFolder && r.parentId === null);
  if (roots.length === 0) return null;
  return roots.reduce((a, b) => (b.createdAt.getTime() > a.createdAt.getTime() ? b : a));
}

/** Every file under `rootId`, with its path relative to that folder, sorted by path. */
export function savedOutputFiles(rows: SavedFileRow[], rootId: string): SavedOutputFile[] {
  const children = new Map<string, SavedFileRow[]>();
  for (const r of rows) {
    if (!r.parentId) continue;
    const list = children.get(r.parentId) ?? [];
    list.push(r);
    children.set(r.parentId, list);
  }
  const out: SavedOutputFile[] = [];
  const seen = new Set<string>();
  function walk(folderId: string, prefix: string, depth: number) {
    if (seen.has(folderId) || depth > 32) return;
    seen.add(folderId);
    for (const r of children.get(folderId) ?? []) {
      const p = prefix ? `${prefix}/${r.name}` : r.name;
      if (r.isFolder) walk(r.id, p, depth + 1);
      else out.push({ fileId: r.id, path: p, size: r.size, mimeType: r.mimeType });
    }
  }
  walk(rootId, "", 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Single-quote a string for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The last path segment, made safe to use as a local file name. */
export function downloadFileName(p: string): string {
  const base = p.split("/").filter(Boolean).pop() ?? "download";
  const clean = base.replace(/[\u0000-\u001f]/g, "").trim();
  return clean && clean !== "." && clean !== ".." ? clean : "download";
}

export function curlDownloadCommand(url: string, fileName: string): string {
  return `curl -fL -o ${shellQuote(fileName)} ${shellQuote(url)}`;
}

/** One output a task produced, wherever it lives. */
export interface TaskOutputSummary {
  path: string;
  size: number | null;
  /** "files" = the app's Files section; "remote" = a storage connection (S3). */
  location: "files" | "remote";
}

/**
 * The note get_task attaches when a task produced output files: the assistant should offer the
 * download rather than fetch everything unasked (outputs can be gigabytes of video).
 */
export function downloadOffer(taskId: string, outputs: TaskOutputSummary[]): string {
  const total = outputs.reduce((sum, o) => sum + (o.size ?? 0), 0);
  const size = total > 0 ? ` (${formatBytes(total)} in total)` : "";
  return (
    `This task produced ${outputs.length} output file${outputs.length === 1 ? "" : "s"}${size}. ` +
    `Ask the user whether they want ${outputs.length === 1 ? "it" : "them"} downloaded before fetching anything. ` +
    `If they do, call get_download_url with id '${taskId}' and each file's path, then run the curl command it returns ` +
    `in a shell on the user's machine. Links expire after an hour.`
  );
}
