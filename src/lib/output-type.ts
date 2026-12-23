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

/** The File rows a "View files" link needs: pass as a Prisma `files` select on Task. */
export const TASK_FILES_LINK_SELECT = {
  where: { OR: [{ parentId: null }, { outputVersion: { not: null } }] },
  select: { id: true, isFolder: true, outputVersion: true },
  orderBy: { createdAt: "asc" },
} as const;

/**
 * Where a task's "View files" link should point. `files` is what TASK_FILES_LINK_SELECT loads:
 * the task's top-level entries and its version folders, oldest first. The latest version's
 * folder opens directly in the file browser (`/files?folder=<id>`); a task saved in the old
 * layout (one top-level folder per run, see output-versions.ts) opens its newest folder. A
 * single top-level file opens its detail view, and anything else falls back to the Files root.
 *
 * Never link to `/tasks/<id>/files` here: that is the raw workspace browser,
 * not the task's output.
 */
export function getTaskFilesHref(files?: { id: string; isFolder?: boolean; outputVersion?: number | null }[] | null): string {
  if (!files || files.length === 0) return "/files";
  const versions = files.filter((f) => typeof f.outputVersion === "number");
  if (versions.length > 0) {
    const latest = versions.reduce((a, b) => (b.outputVersion! >= a.outputVersion! ? b : a));
    return `/files?folder=${encodeURIComponent(latest.id)}`;
  }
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

/** Most earlier output files listed by name in the prompt; the rest are summarised as a count. */
export const MAX_LISTED_EXISTING_OUTPUTS = 50;

/**
 * Files in `existing` that are extra copies of one deliverable under a version suffix
 * (`promo.mp4` + `promo_v2.mp4`), as agents were once told to write them: groups of two or more,
 * each oldest first with the plain name to keep. A lone `report_v2.md` isn't one.
 */
export function suffixedVersionGroups(existing: string[]): { name: string; files: string[] }[] {
  const groups = new Map<string, { name: string; files: { file: string; version: number }[] }>();
  for (const file of existing) {
    const m = /^(.*?)(?:_v(\d+))?(\.[^./]+)?$/i.exec(file);
    if (!m) continue;
    const name = `${m[1]}${m[3] ?? ""}`;
    const key = name.toLowerCase();
    const group = groups.get(key) ?? { name, files: [] };
    group.files.push({ file, version: m[2] ? Number(m[2]) : 1 });
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((g) => g.files.length > 1)
    .map((g) => ({ name: g.name, files: g.files.sort((a, b) => a.version - b.version).map((f) => f.file) }));
}

/**
 * The "### Output file names" prompt section for file/video/design tasks. The workspace's
 * `output/` keeps the previous run's files, and the app saves the whole folder as a new version
 * (`v2/`, `v3/`, … in Files) after each run. So a follow-up changes files in place under their
 * usual names and leaves the rest alone, and the folder is always the complete current set.
 * `existing` lists what's there, relative to output/ (`manifest.json` is exempt since it
 * describes the whole folder).
 */
export function buildOutputNamingSection(existing: string[]): string {
  const rules =
    "### Output file names\n" +
    "Name every output file after what it actually is, using words from the task (e.g. `podcast-intro-teaser.mp4`, `q3-sales-summary.md`), not generic names like `final.mp4`, `output.md` or `result.csv`. " +
    "Don't put a version in the name (no `_v2`, `-final`, …): each run's `output/` is saved as its own version automatically. " +
    "You can write as many files as the task needs, and use subfolders to group them.\n";
  const files = existing.filter((f) => f !== "manifest.json");
  if (files.length === 0) return `${rules}\n`;
  const listed = files.slice(0, MAX_LISTED_EXISTING_OUTPUTS);
  const more = files.length - listed.length;
  const suffixed = suffixedVersionGroups(files);
  const example = suffixed[0];
  return (
    rules +
    "\n**`output/` holds this task's current deliverables** from its earlier run — this run is a follow-up or re-run:\n" +
    listed.map((f) => `- \`${f}\``).join("\n") +
    (more > 0 ? `\n- … and ${more} more` : "") +
    "\n\nWhatever is in `output/` when you finish becomes the new version, as a complete set. The earlier version is already saved separately, so:\n" +
    "- Update a file in place: write the revised one under exactly the same name, replacing the old one. Never add a version suffix or keep an old copy beside it.\n" +
    "- Leave the files you aren't asked to change where they are, untouched. They're part of the new version too.\n" +
    "- Delete a file only when it's no longer a deliverable.\n" +
    "- If there's a `manifest.json`, update it so it describes exactly the files now in `output/`.\n" +
    (example
      ? `- Some files there are older copies kept under version suffixes (e.g. ${example.files.map((f) => `\`${f}\``).join(", ")}). Tidy those up first: keep only the newest of each, under its plain name (\`${example.name}\`), and delete the older copies.\n`
      : "") +
    "\n"
  );
}
