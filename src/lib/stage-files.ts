/**
 * Files a team stage wrote — recorded on the stage when it stops for approval, so the
 * reviewer can open what the stage produced (drafts in `output/`, edited repo files)
 * before letting the next member start. Pure; the worker's walk is in stage-files-runtime.ts.
 */

export interface StageFile {
  /** Path relative to the workspace root, "/"-separated (what /api/tasks/[id]/files/content takes). */
  path: string;
  size: number;
  modifiedAt: string;
}

export interface WorkspaceFileStat {
  path: string;
  size: number;
  mtimeMs: number;
}

/** Most files recorded per stage; the rest are only counted. */
export const MAX_STAGE_FILES = 100;

/**
 * Directories never listed anywhere in the tree: VCS metadata, dependency installs and
 * build caches. Their churn isn't what a reviewer wants to look at.
 */
const SKIPPED_DIRS = new Set([".git", "node_modules", ".next", "__pycache__", ".venv", "venv", ".turbo", ".cache"]);

/**
 * Top-level workspace entries that aren't the stage's work: staged inputs (`input/`), the
 * user's referenced Files (`files/`), and every dot-file/dir the task manager or CLI keeps
 * at the root (`.claude/`, `.task-state.md`, `.subtasks.json`, `.files-index.txt`, …).
 */
const SKIPPED_ROOT_ENTRIES = new Set(["input", "files"]);

/** Should the walk descend into / list this workspace-relative path? */
export function isReviewableWorkspacePath(relPath: string): boolean {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length === 0) return true;
  const [root] = parts;
  if (root.startsWith(".") || SKIPPED_ROOT_ENTRIES.has(root)) return false;
  return !parts.some((p) => SKIPPED_DIRS.has(p));
}

/**
 * The files changed since the stage started (newest first, `output/` before anything else
 * so deliverables lead), capped at `max`. A couple of seconds of slack covers coarse
 * filesystem timestamps; files the stage didn't touch are left out.
 */
export function selectStageFiles(
  files: WorkspaceFileStat[],
  stageStartedAt: string | null,
  max = MAX_STAGE_FILES,
): { files: StageFile[]; omitted: number } {
  const since = stageStartedAt ? Date.parse(stageStartedAt) - 2000 : Number.NEGATIVE_INFINITY;
  const changed = files
    .filter((f) => isReviewableWorkspacePath(f.path) && (Number.isNaN(since) || f.mtimeMs >= since))
    .sort((a, b) => {
      const ao = a.path.startsWith("output/") ? 0 : 1;
      const bo = b.path.startsWith("output/") ? 0 : 1;
      if (ao !== bo) return ao - bo;
      return b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path);
    });
  return {
    files: changed.slice(0, max).map((f) => ({ path: f.path, size: f.size, modifiedAt: new Date(f.mtimeMs).toISOString() })),
    omitted: Math.max(0, changed.length - max),
  };
}

/** Lenient parse of a stored file list (from the teamProgress JSON). */
export function parseStageFiles(raw: unknown): StageFile[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: StageFile[] = [];
  for (const f of raw) {
    if (!f || typeof f !== "object") continue;
    const o = f as Record<string, unknown>;
    if (typeof o.path !== "string" || !o.path) continue;
    out.push({
      path: o.path,
      size: typeof o.size === "number" && Number.isFinite(o.size) ? o.size : 0,
      modifiedAt: typeof o.modifiedAt === "string" ? o.modifiedAt : "",
    });
  }
  return out;
}

/** The prompt note every team stage gets: write files as you go, a human may look at them. */
export function teamStageFilesNote(memberName: string, needsApproval: boolean, nextMemberName: string | null): string {
  const lines = [
    "### Saving Your Work",
    `Write every file this stage produces to disk before you finish — deliverables under \`output/\` for file outputs, or directly in the repository. Don't describe files for a later stage to write, and don't hold them back until the end of the pipeline: the next stage${needsApproval ? " and the human reviewer" : ""} read your work from the workspace.`,
  ];
  if (needsApproval) {
    lines.push(
      `The pipeline pauses after the "${memberName}" stage so a human can review your summary *and the files you wrote*${nextMemberName ? ` before "${nextMemberName}" starts` : ""}. Make sure the files are complete and saved, and list them (with their paths) in your final message.`,
    );
  }
  return lines.join("\n");
}
