// "Copy relative path" in the Files browser copies a path like `files/Designs/logo.png`, which
// the user can paste into a task's description or context. Before the agent starts, the worker
// finds those references (findFileReferences()), copies each file — or folder, recursively —
// into the same relative path inside the task's workspace (`<workspace>/files/…`, outside every
// repo, so nothing is committed) and lists them in the prompt. The path the user pasted is then
// literally a path the agent can open from its working directory.
//
// People also write a Files path without the `files/` prefix (`Ai reference/take_2.m4a`), so a
// bare path that names an existing file is picked up too and copied to `files/<path>`; the
// prompt says where it landed. And because a task can mention a file in passing ("use my
// reference recording") without a path at all, the agent gets an index of the user's Files
// (`.files-index.txt`) and can fetch any of them mid-run by writing `.file-requests.json`,
// which the worker serves within seconds (resolveFileRequest(), file-refs-runtime.ts).
//
// Pure: takes the File rows as data. The DB/disk half is src/lib/file-refs-runtime.ts.

import { formatBytes } from "./storage";

/** Workspace directory referenced Files land in, and the prefix of every copied path. */
export const FILES_REF_DIR = "files";
export const FILES_REF_PREFIX = `${FILES_REF_DIR}/`;

/** Most files one task may pull in through references (folders count their contents). */
export const MAX_REFERENCED_FILES = 500;

export interface FileTreeRow {
  id: string;
  name: string;
  parentId: string | null;
  isFolder: boolean;
}

export interface FileReference {
  id: string;
  /** Path as it lands in the workspace, e.g. `files/Designs/logo.png`. */
  path: string;
  isFolder: boolean;
  /** How the text named it, when that differs from `path` (a bare `Designs/logo.png`). */
  mentioned?: string;
}

export interface StagedFile {
  path: string;
  size: number;
  /** Set when the task named the file differently (no `files/` prefix, a request by name). */
  mentioned?: string;
}

/**
 * The path "Copy relative path" copies for a File, given its ancestors' names from the root
 * down to (and including) the file itself. Virtual folders (Task outputs) aren't part of it:
 * task output folders are root rows in the DB.
 */
export function fileRefPath(names: string[]): string {
  return FILES_REF_PREFIX + names.join("/");
}

/** Walks a row's parent chain to build its fileRefPath(); null for a broken/cyclic chain. */
export function fileRefPathForRow(id: string, rows: Map<string, FileTreeRow>): string | null {
  const names: string[] = [];
  const seen = new Set<string>();
  let current = rows.get(id);
  while (current) {
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    names.unshift(current.name);
    if (current.parentId === null) return fileRefPath(names);
    current = rows.get(current.parentId);
  }
  return null;
}

// A name only "ends" where the next character can't continue a word, so `files/Design`
// doesn't match a folder called `Design` inside the text `files/Designs`.
// (Built with RegExp so the tsconfig's ES2017 target doesn't reject Unicode property escapes.)
const WORD_CHAR = new RegExp("[\\p{L}\\p{N}_-]", "u");
const PATH_CHAR = new RegExp("[\\p{L}\\p{N}_\\-./\\\\]", "u");

function endsAtBoundary(text: string, end: number): boolean {
  if (end >= text.length) return true;
  return !WORD_CHAR.test(text[end]);
}

function indexChildren(rows: FileTreeRow[]): Map<string | null, FileTreeRow[]> {
  const byParent = new Map<string | null, FileTreeRow[]>();
  for (const row of rows) {
    if (!row.name) continue;
    const list = byParent.get(row.parentId) ?? [];
    list.push(row);
    byParent.set(row.parentId, list);
  }
  // Longest names first, so `logo.png.bak` wins over `logo.png` when both would match.
  for (const list of byParent.values()) list.sort((a, b) => b.name.length - a.name.length);
  return byParent;
}

// Longest path under `parentId` matching `text` at `pos`. Names may contain spaces (and even
// slashes, for task-titled output folders), so this matches whole names against the tree
// rather than splitting the text on `/`.
function matchAt(
  text: string,
  pos: number,
  parentId: string | null,
  byParent: Map<string | null, FileTreeRow[]>,
  depth: number,
): { row: FileTreeRow; end: number } | null {
  if (depth > 64) return null;
  let best: { row: FileTreeRow; end: number } | null = null;
  for (const child of byParent.get(parentId) ?? []) {
    if (!text.startsWith(child.name, pos)) continue;
    const end = pos + child.name.length;
    if (child.isFolder && text[end] === "/") {
      const deeper = matchAt(text, end + 1, child.id, byParent, depth + 1);
      if (deeper && (!best || deeper.end > best.end)) best = deeper;
    }
    if (endsAtBoundary(text, end) && (!best || end > best.end)) best = { row: child, end };
  }
  return best;
}

/**
 * Every Files reference in `text` that names an existing File row, deduplicated, in the order
 * they appear. A reference must start the text or follow a character that can't be part of a
 * word or path (so `myfiles/x` and `src/files/x` aren't references). Two forms count:
 *
 * - `files/<path>` — what "Copy relative path" copies; any file or folder.
 * - a bare `<path>` — the same path without the prefix, as people tend to type it. To keep
 *   ordinary words from pulling in whole folders, a bare match must either go below the root
 *   (`Ai reference/take_2.m4a`) or be a root-level *file* with an extension (`brief.pdf`).
 */
export function findFileReferences(text: string, rows: FileTreeRow[]): FileReference[] {
  if (!text || rows.length === 0) return [];
  const byParent = indexChildren(rows);
  const hits: { at: number; ref: FileReference }[] = [];

  let from = 0;
  for (;;) {
    const at = text.indexOf(FILES_REF_PREFIX, from);
    if (at === -1) break;
    from = at + FILES_REF_PREFIX.length;
    if (at > 0 && PATH_CHAR.test(text[at - 1])) continue;
    const match = matchAt(text, from, null, byParent, 0);
    if (!match) continue;
    hits.push({ at, ref: { id: match.row.id, path: text.slice(at, match.end), isFolder: match.row.isFolder } });
    from = match.end;
  }

  const rowsById = new Map(rows.map((r) => [r.id, r]));
  for (const root of byParent.get(null) ?? []) {
    let pos = 0;
    for (;;) {
      const at = text.indexOf(root.name, pos);
      if (at === -1) break;
      pos = at + 1;
      if (at > 0 && PATH_CHAR.test(text[at - 1])) continue;
      const match = matchAt(text, at, null, byParent, 0);
      if (!match) continue;
      const nested = match.row.parentId !== null;
      if (!nested && (match.row.isFolder || !/\.[A-Za-z0-9]{1,8}$/.test(match.row.name))) continue;
      const mentioned = text.slice(at, match.end);
      const path = fileRefPathForRow(match.row.id, rowsById) ?? fileRefPath([mentioned]);
      hits.push({ at, ref: { id: match.row.id, path, isFolder: match.row.isFolder, mentioned } });
    }
  }

  // In order of appearance; the first mention of a row wins (a `files/` one over a bare one at
  // the same spot, since both scans can't start at the same character).
  hits.sort((a, b) => a.at - b.at);
  const found = new Map<string, FileReference>();
  for (const hit of hits) if (!found.has(hit.ref.id)) found.set(hit.ref.id, hit.ref);
  // A file inside a referenced folder comes along with the folder; don't copy it twice.
  const refs = [...found.values()];
  return refs.filter((ref) => !refs.some((other) => other !== ref && other.isFolder && ref.path.startsWith(`${other.path}/`)));
}

/** Most paths one `.file-requests.json` may ask for. */
export const MAX_FILE_REQUESTS = 50;
/** Workspace-root files of the mid-run file request hand-off (outside every repo). */
export const FILES_INDEX_FILE = ".files-index.txt";
export const FILE_REQUESTS_FILE = ".file-requests.json";
export const FILE_REQUESTS_RESULT_FILE = ".file-requests.result.json";
/** Most lines `.files-index.txt` lists. */
export const MAX_INDEXED_FILES = 5000;

/**
 * Parses `.file-requests.json`: an array of paths (strings or `{ "path": … }`), or an object
 * with such an array under `files`. Blank and duplicate entries are dropped; capped at
 * MAX_FILE_REQUESTS.
 */
export function parseFileRequests(raw: unknown): { requests: string[]; error?: string } {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { files?: unknown }).files)
    ? (raw as { files: unknown[] }).files
    : null;
  if (!list) return { requests: [], error: 'Expected a JSON array of paths, e.g. ["Ai reference/take_2.m4a"]' };
  const requests: string[] = [];
  for (const entry of list) {
    const value = typeof entry === "string" ? entry : entry && typeof entry === "object" ? (entry as { path?: unknown }).path : undefined;
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed && !requests.includes(trimmed)) requests.push(trimmed);
    if (requests.length >= MAX_FILE_REQUESTS) break;
  }
  if (requests.length === 0) return { requests, error: "No paths in the request" };
  return { requests };
}

function normalizeRequest(request: string): string {
  let value = request.trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  value = value.replace(/^\.\//, "").replace(/^\/+/, "");
  if (value.startsWith(FILES_REF_PREFIX)) value = value.slice(FILES_REF_PREFIX.length);
  return value.replace(/\/+$/, "");
}

export type FileRequestResolution =
  | { request: string; ok: true; ref: FileReference }
  | { request: string; ok: false; error: string; suggestions: string[] };

/**
 * Resolves one path the agent asked for to a File row: the exact path (with or without
 * `files/`), then the same ignoring case, then — for a bare name — the one file with that name
 * anywhere in the tree. Otherwise an error plus up to five similarly named files.
 */
export function resolveFileRequest(request: string, rows: FileTreeRow[]): FileRequestResolution {
  const wanted = normalizeRequest(request);
  if (!wanted) return { request, ok: false, error: "Empty path", suggestions: [] };
  const rowsById = new Map(rows.map((r) => [r.id, r]));
  const toRef = (row: FileTreeRow): FileReference => ({
    id: row.id,
    path: fileRefPathForRow(row.id, rowsById) ?? fileRefPath([row.name]),
    isFolder: row.isFolder,
    mentioned: request,
  });

  const exact = matchAt(wanted, 0, null, indexChildren(rows), 0);
  if (exact && exact.end === wanted.length) return { request, ok: true, ref: toRef(exact.row) };
  const lowerRows = rows.map((r) => ({ ...r, name: r.name.toLowerCase() }));
  const folded = matchAt(wanted.toLowerCase(), 0, null, indexChildren(lowerRows), 0);
  if (folded && folded.end === wanted.length) return { request, ok: true, ref: toRef(rowsById.get(folded.row.id)!) };

  const base = wanted.slice(wanted.lastIndexOf("/") + 1).toLowerCase();
  const sameName = rows.filter((r) => r.name.toLowerCase() === base);
  if (sameName.length === 1) return { request, ok: true, ref: toRef(sameName[0]) };
  if (sameName.length > 1) {
    return { request, ok: false, error: `${sameName.length} files are called "${sameName[0].name}"; ask for one by its full path`, suggestions: sameName.slice(0, 5).map((r) => toRef(r).path) };
  }
  const stem = base.replace(/\.[^.]*$/, "");
  const similar = stem.length >= 3 ? rows.filter((r) => !r.isFolder && r.name.toLowerCase().includes(stem)) : [];
  return { request, ok: false, error: "Not found in Files", suggestions: similar.slice(0, 5).map((r) => toRef(r).path) };
}

/** `.files-index.txt`: every file in the user's Files section by its `files/…` path. */
export function buildFilesIndex(rows: (FileTreeRow & { size?: number | null })[]): string {
  const rowsById = new Map(rows.map((r) => [r.id, r]));
  const lines: string[] = [];
  for (const row of rows) {
    if (row.isFolder) continue;
    const refPath = fileRefPathForRow(row.id, rowsById);
    if (refPath) lines.push(row.size != null ? `${refPath}\t${formatBytes(row.size)}` : refPath);
  }
  lines.sort((a, b) => a.localeCompare(b));
  const shown = lines.slice(0, MAX_INDEXED_FILES);
  const more = lines.length > shown.length ? `\n… and ${lines.length - shown.length} more (ask for them by path)` : "";
  return `# Files in the user's Files section (${lines.length}). Fetch one by writing its path to ${FILE_REQUESTS_FILE}.\n${shown.join("\n")}${more}\n`;
}

/** Prompt section telling the agent how to look up and fetch files from the user's Files. */
export function buildFileRequestsSection(indexedCount: number): string {
  if (indexedCount === 0) return "";
  return `## The user's Files
The user keeps files in the task manager's Files section (${indexedCount} file${indexedCount === 1 ? "" : "s"}). When the task mentions a file — a reference recording, footage, a logo, a brief — that isn't in your workspace and wasn't attached, don't conclude it's missing or ask for it to be uploaded: look for it there.

- \`${FILES_INDEX_FILE}\` (workspace root) lists every one of them as \`files/<path>\` with its size.
- To fetch files, write a JSON array of their paths (with or without \`files/\`; a bare file name works when it's unique) to \`${FILE_REQUESTS_FILE}\` at the workspace root. Within a few seconds the worker copies them into \`files/…\` in your workspace and writes \`${FILE_REQUESTS_RESULT_FILE}\` listing what was copied and what couldn't be found (with similar names).
- Wait for the result rather than ending your turn, e.g.:
  \`rm -f ${FILE_REQUESTS_RESULT_FILE}; echo '["Ai reference/take_2.m4a"]' > ${FILE_REQUESTS_FILE}; for i in $(seq 60); do [ -f ${FILE_REQUESTS_RESULT_FILE} ] && break; sleep 2; done; cat ${FILE_REQUESTS_RESULT_FILE}\`
- The copies are outside the repositories — don't commit them; changes to them aren't saved back to Files.
- Only report a file as missing if it isn't in the index and a request for it comes back not found.`;
}

/** Rejects a path segment that could escape its folder once written to disk. */
export function isSafePathSegment(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !name.includes("\\") && !name.includes("\0");
}

/** Whether a reference path is safe to write under the workspace (no `..` segments etc). */
export function isSafeRefPath(refPath: string): boolean {
  if (!refPath.startsWith(FILES_REF_PREFIX)) return false;
  return refPath.split("/").every(isSafePathSegment);
}

/** Prompt section listing the referenced Files copied into the workspace ("" when none). */
export function buildReferencedFilesSection(files: StagedFile[]): string {
  if (files.length === 0) return "";
  const shown = files.slice(0, 200);
  return `### Referenced Files\nThe Files-section paths mentioned in this task refer to files from the task manager's Files section. They have been copied to these paths in your working directory (outside the repositories — don't commit them; changes to these copies aren't saved back):\n${shown
    .map((f) => `- ${f.path} (${formatBytes(f.size)})${f.mentioned && f.mentioned !== f.path ? ` — mentioned as \`${f.mentioned}\`` : ""}`)
    .join("\n")}${files.length > shown.length ? `\n- … and ${files.length - shown.length} more` : ""}\n\n`;
}
