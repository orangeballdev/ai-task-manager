/**
 * Output type helpers shared between client components, API routes, the
 * prompt-builder, and the worker.
 *
 * - `repository` — the agent clones repos, writes code, and pushes commits/PRs.
 * - `file`       — the agent writes documents/files into the workspace `output/`
 *                  directory; they surface in the Files viewer.
 * - `design`     — a specialised file output: the agent produces polished,
 *                  self-contained HTML design mockups (app/UI screens) into
 *                  `output/`, rendered live in the Files viewer.
 * - `video`      — file output of the video workload: rendered media, timelines and
 *                  sidecars written to `output/`, saved locally and/or uploaded to
 *                  remote storage (see src/lib/storage.ts).
 * - `result`     — no files and no commits: the agent's final message *is* the
 *                  output, shown inline in the Result section of the task
 *                  details page. Repos (if any) are cloned as read-only context.
 *
 * The output type is the *delivery* dimension. Which ones a task may use depends on its
 * workload (src/plugins/registry.ts) — validateWorkloadTask() in src/lib/workloads.ts
 * checks the pair.
 */
export type OutputType = "repository" | "file" | "design" | "video" | "result";

/**
 * File-based outputs (`file`, `design` and `video`) all write to the workspace
 * `output/` directory, clone repos as read-only context only, and surface their
 * results in the Files viewer rather than as a git branch/PR.
 */
export function isFileBasedOutput(outputType?: string | null): boolean {
  return outputType === "file" || outputType === "design" || outputType === "video";
}

/** True only for the design flavour of file output. */
export function isDesignOutput(outputType?: string | null): boolean {
  return outputType === "design";
}

/** True for the inline-result output type (no files, no commits). */
export function isResultOutput(outputType?: string | null): boolean {
  return outputType === "result";
}

/**
 * Every non-repository output type: repos are cloned as read-only context and
 * the worker never creates a branch, commits, pushes or opens a PR.
 */
export function isReadOnlyOutput(outputType?: string | null): boolean {
  return isFileBasedOutput(outputType) || isResultOutput(outputType);
}

/** Coerce arbitrary input to a valid stored output type. */
export function normalizeOutputType(value: unknown): OutputType {
  return value === "file" || value === "design" || value === "video" || value === "result" ? value : "repository";
}

/**
 * Where a task's "View files" link should point. `files` is the task's
 * top-level file entries — a task's output normally lives in one wrapper
 * folder, so that folder opens directly in the file browser
 * (`/files?folder=<id>`). A single top-level file opens its detail view, and
 * anything else falls back to the Files root.
 *
 * Never link to `/tasks/<id>/files` here: that is the raw workspace browser,
 * not the task's output.
 */
export function getTaskFilesHref(files?: { id: string; isFolder?: boolean }[] | null): string {
  if (!files || files.length === 0) return "/files";
  // A re-run saves its output as a new version folder ("Title (v2)", …) beside the earlier
  // ones; callers list them oldest first, so the last folder is the latest run's.
  if (files.length > 1) {
    return files.every((f) => f.isFolder)
      ? `/files?folder=${encodeURIComponent(files[files.length - 1]!.id)}`
      : "/files";
  }
  const entry = files[0]!;
  // Entries without isFolder (older payloads) go through /files/[id], which
  // itself redirects folders to /files?folder=<id>.
  return entry.isFolder
    ? `/files?folder=${encodeURIComponent(entry.id)}`
    : `/files/${encodeURIComponent(entry.id)}`;
}

/**
 * Name of a task's output folder for its `version`-th saved run: the first is just the task
 * title, later runs get " (v2)", " (v3)", … so a re-run never overwrites earlier output.
 */
export function outputVersionFolderName(title: string, version: number): string {
  const base = title.trim().slice(0, 100) || "Output";
  return version <= 1 ? base : `${base} (v${version})`;
}

/**
 * The version number for a task's next saved run, from the names of its existing top-level
 * output folders: one past the highest " (vN)" suffix (an unsuffixed folder counts as v1), so
 * deleting a middle version never makes a later run reuse a name. 1 when there are none.
 */
export function nextOutputVersion(existingFolderNames: string[]): number {
  let max = 0;
  for (const name of existingFolderNames) {
    const m = /\(v(\d+)\)$/.exec(name.trim());
    max = Math.max(max, m ? Number(m[1]) : 1);
  }
  return max + 1;
}
