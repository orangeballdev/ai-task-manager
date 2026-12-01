// "Copy relative path" in the Files browser copies a path like `files/Designs/logo.png`, which
// the user can paste into a task's description or context. Before the agent starts, the worker
// finds those references (findFileReferences()), copies each file — or folder, recursively —
// into the same relative path inside the task's workspace (`<workspace>/files/…`, outside every
// repo, so nothing is committed) and lists them in the prompt. The path the user pasted is then
// literally a path the agent can open from its working directory.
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
  /** Path as written in the text and as it lands in the workspace, e.g. `files/Designs/logo.png`. */
  path: string;
  isFolder: boolean;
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
 * Every `files/…` reference in `text` that names an existing File row, deduplicated, in the
 * order they appear. A reference must start the text or follow a character that can't be part
 * of a word or path (so `myfiles/x` and `src/files/x` aren't references).
 */
export function findFileReferences(text: string, rows: FileTreeRow[]): FileReference[] {
  if (!text || !text.includes(FILES_REF_PREFIX)) return [];
  const byParent = indexChildren(rows);
  const found = new Map<string, FileReference>();
  let from = 0;
  for (;;) {
    const at = text.indexOf(FILES_REF_PREFIX, from);
    if (at === -1) break;
    from = at + FILES_REF_PREFIX.length;
    if (at > 0 && PATH_CHAR.test(text[at - 1])) continue;
    const match = matchAt(text, from, null, byParent, 0);
    if (!match) continue;
    const path = text.slice(at, match.end);
    if (!found.has(match.row.id)) found.set(match.row.id, { id: match.row.id, path, isFolder: match.row.isFolder });
    from = match.end;
  }
  // A file inside a referenced folder comes along with the folder; don't copy it twice.
  const refs = [...found.values()];
  return refs.filter((ref) => !refs.some((other) => other !== ref && other.isFolder && ref.path.startsWith(`${other.path}/`)));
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
export function buildReferencedFilesSection(files: { path: string; size: number }[]): string {
  if (files.length === 0) return "";
  const shown = files.slice(0, 200);
  return `### Referenced Files\nThe \`${FILES_REF_PREFIX}…\` paths mentioned in this task refer to files from the task manager's Files section. They have been copied to the same relative paths in your working directory (outside the repositories — don't commit them; changes to these copies aren't saved back):\n${shown
    .map((f) => `- ${f.path} (${formatBytes(f.size)})`)
    .join("\n")}${files.length > shown.length ? `\n- … and ${files.length - shown.length} more` : ""}\n\n`;
}
