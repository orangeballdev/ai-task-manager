// Lists the files under a directory for the task page's output viewer (the live workspace
// output/). Filesystem only — no DB — so it's unit-tested directly against a temp dir.
import fs from "fs/promises";
import path from "path";
import { WORKSPACE_LIST_MAX_DEPTH, WORKSPACE_LIST_MAX_FILES } from "@/lib/task-output-viewer";

export interface DirFile {
  /** Path relative to the listed directory, "/"-separated. */
  path: string;
  size: number;
}

/**
 * Every regular file under `dir` (symlinks are skipped, so nothing outside it is listed), sorted
 * by path, capped at `maxFiles` / `maxDepth`. A missing directory lists as empty.
 */
export async function listDirFiles(
  dir: string,
  opts: { maxFiles?: number; maxDepth?: number } = {},
): Promise<{ files: DirFile[]; truncated: boolean }> {
  const maxFiles = opts.maxFiles ?? WORKSPACE_LIST_MAX_FILES;
  const maxDepth = opts.maxDepth ?? WORKSPACE_LIST_MAX_DEPTH;
  const files: DirFile[] = [];
  let truncated = false;

  async function walk(abs: string, rel: string, depth: number): Promise<void> {
    if (truncated) return;
    let entries: import("fs").Dirent[];
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childAbs = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) await walk(childAbs, childRel, depth + 1);
        else truncated = true;
      } else if (entry.isFile()) {
        if (files.length >= maxFiles) {
          truncated = true;
          return;
        }
        try {
          const st = await fs.stat(childAbs);
          files.push({ path: childRel, size: st.size });
        } catch {
          /* vanished while listing */
        }
      }
    }
  }

  await walk(dir, "", 0);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, truncated };
}
