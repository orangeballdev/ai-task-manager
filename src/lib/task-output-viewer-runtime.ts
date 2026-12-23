// I/O half of the task page's output-files viewer: reads the task's saved output (Files rows),
// its live workspace output/ and its remote manifest, and lists one of them with the URLs of
// the existing file endpoints. Pure rules are in task-output-viewer.ts.
import path from "path";
import { prisma } from "@/lib/db";
import { getWorkspacePath } from "@/lib/workspace";
import { contentTypeFor, parseRemoteOutputs } from "@/lib/storage";
import { savedOutputFiles, type SavedFileRow } from "@/lib/download-links";
import { currentOutputCopies, latestOutputFolder, outputFolderLabel } from "@/lib/output-versions";
import { listDirFiles } from "@/lib/output-dir-listing";
import {
  chooseOutputSource,
  outputFileUrls,
  type OutputViewerFile,
  type OutputViewerListing,
} from "@/lib/task-output-viewer";

/** The listing the viewer shows for a task, or null when the task doesn't exist. */
export async function listTaskOutputViewer(taskId: string): Promise<OutputViewerListing | null> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { id: true, status: true, remoteOutputs: true, isRecurringTemplate: true },
  });
  if (!task) return null;
  const empty: OutputViewerListing = { source: null, folderId: null, folderName: null, files: [], truncated: false };
  if (task.isRecurringTemplate) return empty;

  const rows: SavedFileRow[] = await prisma.file.findMany({
    where: { taskId },
    select: { id: true, parentId: true, name: true, isFolder: true, size: true, mimeType: true, createdAt: true, outputVersion: true },
  });
  const latest = latestOutputFolder(rows);
  const manifest = parseRemoteOutputs(task.remoteOutputs);
  const current = currentOutputCopies(latest?.outputVersion, manifest?.version);
  const folder = current.saved ? latest : null;
  const saved = folder ? savedOutputFiles(rows, folder.id) : [];
  const remote = current.remote ? manifest?.files ?? [] : [];
  const workspace = await listDirFiles(path.join(getWorkspacePath(taskId), "output"));

  const source = chooseOutputSource({
    status: task.status,
    savedCount: saved.length,
    workspaceCount: workspace.files.length,
    remoteCount: remote.length,
  });

  const make = (
    p: string,
    size: number | null,
    mimeType: string | null,
    location: OutputViewerFile["location"],
    fileId?: string,
  ): OutputViewerFile => ({
    path: p,
    name: p.split("/").pop() ?? p,
    size,
    mimeType,
    location,
    ...outputFileUrls(taskId, { path: p, location, fileId }),
  });

  let files: OutputViewerFile[] = [];
  if (source === "workspace") {
    files = workspace.files.map((f) => make(f.path, f.size, contentTypeFor(f.path), "workspace"));
  } else if (source === "files" || source === "remote") {
    // A remote-output task keeps only small sidecars in Files; the rest is in the bucket.
    const seen = new Set(saved.map((f) => f.path));
    files = [
      ...saved.map((f) => make(f.path, f.size, f.mimeType, "files", f.fileId)),
      ...remote.filter((f) => !seen.has(f.path)).map((f) => make(f.path, f.size, f.contentType ?? null, "remote")),
    ].sort((a, b) => a.path.localeCompare(b.path));
  }

  return {
    source,
    folderId: folder?.id ?? null,
    folderName: folder ? outputFolderLabel(rows, folder) : null,
    files,
    truncated: source === "workspace" && workspace.truncated,
  };
}
