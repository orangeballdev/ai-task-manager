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

/** Most earlier output files listed by name in the prompt; the rest are summarised as a count. */
export const MAX_LISTED_EXISTING_OUTPUTS = 50;

/**
 * The next free versioned name for `fileName` among `taken` (paths relative to output/):
 * `promo-video.mp4` → `promo-video_v2.mp4` → `promo-video_v3.mp4`, … continuing from the
 * highest `_vN` already taken. Returns `fileName` unchanged when it isn't taken yet.
 */
export function nextVersionedFileName(fileName: string, taken: string[]): string {
  const takenSet = new Set(taken.map((t) => t.toLowerCase()));
  if (!takenSet.has(fileName.toLowerCase())) return fileName;
  const slash = fileName.lastIndexOf("/");
  const dir = slash >= 0 ? fileName.slice(0, slash + 1) : "";
  const base = fileName.slice(dir.length);
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot) : "";
  const stem = (dot > 0 ? base.slice(0, dot) : base).replace(/_v\d+$/i, "");
  let version = 2;
  const pattern = new RegExp(`^${escapeRegExp(dir + stem)}_v(\\d+)${escapeRegExp(ext)}$`, "i");
  for (const t of taken) {
    const m = pattern.exec(t);
    if (m) version = Math.max(version, Number(m[1]) + 1);
  }
  let candidate = `${dir}${stem}_v${version}${ext}`;
  while (takenSet.has(candidate.toLowerCase())) candidate = `${dir}${stem}_v${++version}${ext}`;
  return candidate;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The "### Output file names" prompt section for file/video/design tasks. Output files are
 * saved per run, but the workspace's `output/` keeps the previous run's files, so a follow-up
 * that writes `final.mp4` again silently replaces the earlier deliverable. This tells the agent
 * to pick descriptive names and, when a name is already taken by an earlier run, to add `_v2`,
 * `_v3`, … instead of overwriting — listing the files already there (`existing`, relative to
 * output/; `manifest.json` is exempt since it describes the whole folder).
 */
export function buildOutputNamingSection(existing: string[]): string {
  const rules =
    "### Output file names\n" +
    "Name every output file after what it actually is, using words from the task (e.g. `podcast-intro-teaser.mp4`, `q3-sales-summary.md`), not generic names like `final.mp4`, `output.md` or `result.csv`. " +
    "You can write as many files as the task needs, and use subfolders to group them.\n";
  const files = existing.filter((f) => f !== "manifest.json");
  if (files.length === 0) return `${rules}\n`;
  const listed = files.slice(0, MAX_LISTED_EXISTING_OUTPUTS);
  const more = files.length - listed.length;
  const example = listed.find((f) => /\.[a-z0-9]+$/i.test(f)) ?? listed[0];
  return (
    rules +
    "\n**Files from earlier runs of this task are already in `output/`** — this run is a follow-up or re-run:\n" +
    listed.map((f) => `- \`${f}\``).join("\n") +
    (more > 0 ? `\n- … and ${more} more` : "") +
    "\n\nNever overwrite or delete these. When you produce a new or revised version of one of them, keep the same descriptive name and add a version suffix before the extension — " +
    `\`${example}\` becomes \`${nextVersionedFileName(example, files)}\` (then \`_v3\`, … — use the next number not already taken). ` +
    "New deliverables that don't replace an earlier file just get their own descriptive name. " +
    "If the task keeps a `manifest.json`, update it in place: keep the earlier entries and add the new files.\n\n"
  );
}
