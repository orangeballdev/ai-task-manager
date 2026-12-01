// Worker half of "Copy relative path": copies the Files-section files a task's description or
// context references (`files/…`, see src/lib/file-refs.ts) into the task's workspace at the
// same relative paths, so the path the user pasted is one the agent can open.
import fs from "fs";
import path from "path";
import { resolveTaskFilePath } from "./task-files";
import {
  FILES_REF_DIR,
  MAX_REFERENCED_FILES,
  findFileReferences,
  isSafeRefPath,
  type FileTreeRow,
} from "./file-refs";

export interface StagedReferencedFiles {
  files: { path: string; size: number }[];
  skipped: string[];
}

export async function stageReferencedFiles(opts: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the worker's telemetry-wrapped client
  prisma: any;
  workspacePath: string;
  texts: (string | null | undefined)[];
}): Promise<StagedReferencedFiles> {
  const text = opts.texts.filter(Boolean).join("\n\n");
  const result: StagedReferencedFiles = { files: [], skipped: [] };
  if (!text.includes(`${FILES_REF_DIR}/`)) return result;

  const rows: FileTreeRow[] = await opts.prisma.file.findMany({ select: { id: true, name: true, parentId: true, isFolder: true } });
  const refs = findFileReferences(text, rows);
  if (refs.length === 0) return result;

  const children = new Map<string, FileTreeRow[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    const list = children.get(row.parentId) ?? [];
    list.push(row);
    children.set(row.parentId, list);
  }

  // Expand folders into their files, keeping each file's path relative to the workspace.
  const targets: { id: string; path: string }[] = [];
  const expand = (id: string, refPath: string, isFolder: boolean, depth: number) => {
    if (targets.length >= MAX_REFERENCED_FILES || depth > 64) return;
    if (!isFolder) {
      targets.push({ id, path: refPath });
      return;
    }
    for (const child of children.get(id) ?? []) expand(child.id, `${refPath}/${child.name}`, child.isFolder, depth + 1);
  };
  for (const ref of refs) expand(ref.id, ref.path, ref.isFolder, 0);

  const root = path.resolve(opts.workspacePath, FILES_REF_DIR);
  for (const target of targets) {
    if (!isSafeRefPath(target.path)) {
      result.skipped.push(target.path);
      continue;
    }
    const dest = path.resolve(opts.workspacePath, target.path);
    if (!dest.startsWith(root + path.sep)) {
      result.skipped.push(target.path);
      continue;
    }
    try {
      const file = await opts.prisma.file.findUnique({
        where: { id: target.id },
        select: { content: true, blob: true, diskPath: true },
      });
      if (!file) continue;
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      if (file.diskPath) {
        await fs.promises.copyFile(resolveTaskFilePath(file.diskPath), dest);
      } else {
        await fs.promises.writeFile(dest, file.blob ? Buffer.from(file.blob) : Buffer.from(file.content ?? "", "utf-8"));
      }
      const stat = await fs.promises.stat(dest);
      result.files.push({ path: target.path, size: stat.size });
    } catch {
      result.skipped.push(target.path);
    }
  }
  return result;
}
