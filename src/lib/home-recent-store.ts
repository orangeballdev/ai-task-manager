// The DB/disk half of the Home page's Recent grid (rules in home-recent.ts): the user's pinned
// tasks and the latest ones (loadRecentRows() in recent-store.ts, shared with list_recent),
// their output files, a markdown excerpt and, for PR tasks still on disk, a
// `git diff --shortstat` of the work.
import { execFile } from "child_process";
import { existsSync } from "fs";
import { open } from "fs/promises";
import { prisma } from "./db";
import { getRepoDest } from "./workspace";
import { HOME_RECENT_LIMIT, markdownExcerpt, parseShortStat, pickRecentPreview, type DiffStat, type RecentPreview } from "./home-recent";
import { loadRecentRows } from "./recent-store";
import { recentRowContext, recentRowStatus, type StatusTone } from "./shell";

export { HOME_RECENT_LIMIT };

export interface HomeRecentCard {
  id: string;
  title: string;
  workload: string;
  statusLabel: string;
  tone: StatusTone;
  needsYou: boolean;
  /** The repo alias ("<alias> +N" for several), else the workload — the row's second line. */
  context: string;
  contextIsRepo: boolean;
  /** Pinned by this user (RecentPin) — shown first, with a filled pin. */
  pinned: boolean;
  updatedAt: string;
  preview: RecentPreview;
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 1500, maxBuffer: 64 * 1024 }, (err, stdout) => resolve(err ? "" : stdout.trim()));
  });
}

/** +/- counts of the task's first repo against its base, when the workspace is still on disk. */
async function diffStatFor(taskId: string, repo: { alias: string; branch: string | null } | undefined): Promise<DiffStat | null> {
  if (!repo) return null;
  const dest = getRepoDest(taskId, repo.alias);
  if (!existsSync(dest)) return null;
  const range = `${repo.branch ? `origin/${repo.branch}` : "origin/HEAD"}...HEAD`;
  const [short, names] = await Promise.all([git(dest, ["diff", "--shortstat", range]), git(dest, ["diff", "--name-only", range])]);
  const counts = parseShortStat(short);
  if (!counts) return null;
  return { ...counts, paths: names.split("\n").filter(Boolean).slice(0, 3) };
}

async function readHead(file: { content: string | null; diskPath: string | null }): Promise<string | null> {
  if (file.content !== null) return file.content.slice(0, 8192);
  if (!file.diskPath || !existsSync(file.diskPath)) return null;
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(file.diskPath, "r");
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Home's Recent grid for this user: pinned cards first, then the latest (loadRecentRows()). */
export async function loadHomeRecent(userId: string | null | undefined, limit = HOME_RECENT_LIMIT): Promise<HomeRecentCard[]> {
  const { rows: tasks, pins, files: byTask } = await loadRecentRows(userId, { limit });
  if (tasks.length === 0) return [];

  const now = new Date();
  return Promise.all(
    tasks.map(async (t) => {
      const diff = t.prUrl ? await diffStatFor(t.id, t.repos[0]) : null;
      let preview = pickRecentPreview(t, byTask.get(t.id) ?? [], diff);
      if (preview.kind === "markdown") {
        const row = await prisma.file.findUnique({ where: { id: preview.fileId }, select: { content: true, diskPath: true } });
        const head = row ? await readHead(row) : null;
        preview = head ? { ...preview, ...markdownExcerpt(head) } : { kind: "placeholder", workload: t.workload || "coding" };
      }
      const s = recentRowStatus(t, now);
      return {
        id: t.id,
        title: t.title,
        workload: t.workload || "coding",
        statusLabel: s.label,
        tone: s.tone,
        needsYou: s.needsYou,
        context: recentRowContext(t),
        contextIsRepo: t.repos.length > 0,
        pinned: pins.has(t.id),
        updatedAt: t.updatedAt.toISOString(),
        preview,
      };
    }),
  );
}
