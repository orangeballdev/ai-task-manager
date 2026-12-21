// Where large/binary task output files (videos, images, archives — anything too big or not
// sensible to store as text in File.content) live on disk, mirroring src/lib/attachments.ts:
// `TASK_FILES_PATH` (docker-compose points it at the shared `/data` volume so both the app
// and the worker, which may be different containers, see the same files), falling back to
// `<cwd>/data/task-files` for a local `npm run dev` + `npm run worker` checkout.
//
// File.diskPath is stored relative to this directory (never an absolute path) so the
// directory can move between environments without invalidating every row.

import path from "path";

export function getTaskFilesDir(): string {
  const configured = process.env.TASK_FILES_PATH?.trim();
  return path.resolve(/*turbopackIgnore: true*/ configured || path.join(process.cwd(), "data/task-files"));
}

/**
 * Resolves a `File.diskPath` to an absolute path, guarding against path traversal
 * (a diskPath that escapes the task-files directory via `..` segments or an absolute
 * path of its own). Throws rather than silently serving the wrong file.
 */
export function resolveTaskFilePath(diskPath: string, dir: string = getTaskFilesDir()): string {
  const base = path.resolve(/*turbopackIgnore: true*/ dir);
  const resolved = path.resolve(base, diskPath);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Refusing to resolve task file path outside ${base}: ${diskPath}`);
  }
  return resolved;
}
