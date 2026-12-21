// The DB/disk half of the Home page's Recent grid (rules in home-recent.ts): the latest
// tasks, their output files, a markdown excerpt and, for PR tasks still on disk, a
// `git diff --shortstat` of the work.
import { execFile } from "child_process";
import { existsSync } from "fs";
import { open } from "fs/promises";
import { prisma } from "./db";
import { getRepoDest } from "./workspace";
import { markdownExcerpt, parseShortStat, pickRecentPreview, type DiffStat, type RecentFile, type RecentPreview } from "./home-recent";
import { recentRowStatus, type StatusTone } from "./shell";

export const HOME_RECENT_LIMIT = 9;

export interface HomeRecentCard {
  id: string;
  title: string;
  workload: string;
  statusLabel: string;
  tone: StatusTone;
  needsYou: boolean;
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

export async function loadHomeRecent(limit = HOME_RECENT_LIMIT): Promise<HomeRecentCard[]> {
  const tasks = (await prisma.task.findMany({
    where: { isRecurringTemplate: false },
    select: {
      id: true, title: true, workload: true, status: true, reviewStatus: true, prUrl: true, prUrls: true, prNumber: true,
      targetBranch: true, scheduledFor: true, isEnabled: true, fileReviews: true, updatedAt: true,
      repos: { select: { alias: true, branch: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  })) as {
    id: string; title: string; workload: string | null; status: string; reviewStatus: string | null; prUrl: string | null; prUrls: string | null;
    prNumber: number | null; targetBranch: string | null; scheduledFor: Date | null; isEnabled: boolean; fileReviews: string | null; updatedAt: Date;
    repos: { alias: string; branch: string | null }[];
  }[];
  if (tasks.length === 0) return [];

  const files = (await prisma.file.findMany({
    where: { taskId: { in: tasks.map((t) => t.id) }, isFolder: false },
    select: { id: true, name: true, mimeType: true, size: true, taskId: true },
    orderBy: { createdAt: "asc" },
  })) as (RecentFile & { taskId: string })[];
  const byTask = new Map<string, RecentFile[]>();
  for (const f of files) byTask.set(f.taskId, [...(byTask.get(f.taskId) ?? []), f]);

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
        updatedAt: t.updatedAt.toISOString(),
        preview,
      };
    }),
  );
}
