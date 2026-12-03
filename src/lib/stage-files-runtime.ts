import fs from "fs";
import path from "path";
import { isReviewableWorkspacePath, selectStageFiles, type StageFile, type WorkspaceFileStat } from "./stage-files";

/** Stop walking after this many entries, so a huge repo can't stall the pipeline. */
const MAX_WALK_ENTRIES = 50_000;

/**
 * The files under `workspaceRoot` changed since the stage started (see selectStageFiles()).
 * Never throws — a walk that fails returns what it found so far.
 */
export async function collectStageFiles(
  workspaceRoot: string,
  stageStartedAt: string | null,
): Promise<{ files: StageFile[]; omitted: number }> {
  const found: WorkspaceFileStat[] = [];
  let seen = 0;
  const walk = async (rel: string): Promise<void> => {
    if (seen >= MAX_WALK_ENTRIES) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(workspaceRoot, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++seen >= MAX_WALK_ENTRIES) return;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (!isReviewableWorkspacePath(childRel)) continue;
      if (entry.isDirectory()) {
        await walk(childRel);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.stat(path.join(workspaceRoot, childRel));
          found.push({ path: childRel, size: st.size, mtimeMs: st.mtimeMs });
        } catch { /* vanished mid-walk */ }
      }
    }
  };
  await walk("");
  return selectStageFiles(found, stageStartedAt);
}
