// "Last accessed" for Files and Agent tools reference files — by users and by agents.
//
// A user access is opening a file's page or downloading/previewing it (Files UI, a signed
// download link). An agent access is a task run getting the file: staged into its workspace
// (a referenced `files/…` path or a `.file-requests.json` request), read over MCP
// (`read_task_file`), or — for Agent tools reference files, which agents read in place — the run's log
// mentioning the file's path.
//
// Recording an access never bumps `updatedAt` (that's "Date Modified"), and it's throttled:
// a video seeking through Range requests would otherwise write a row per request.
// Every call is best effort — failing to record an access must never fail the access itself.

export type FileAccessor = "user" | "agent";

/** Re-record an access only once this much time has passed since the stored one. */
export const ACCESS_THROTTLE_MS = 60_000;

/** Ids whose stored access is old enough to be overwritten. Pure, unit-tested. */
export function idsNeedingAccessUpdate(
  rows: { id: string; lastAccessedAt: Date | string | null; lastAccessedBy?: string | null }[],
  by: FileAccessor,
  now: Date,
): string[] {
  return rows
    .filter((r) => {
      if (!r.lastAccessedAt) return true;
      // A different accessor is always worth recording ("agent" shouldn't hide a user's open).
      if (r.lastAccessedBy && r.lastAccessedBy !== by) return true;
      const at = new Date(r.lastAccessedAt).getTime();
      return !Number.isFinite(at) || now.getTime() - at >= ACCESS_THROTTLE_MS;
    })
    .map((r) => r.id);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaLike = any;

type Model = "file" | "agentToolFile";

async function record(prisma: PrismaLike, model: Model, ids: string[], by: FileAccessor, now: Date): Promise<void> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return;
  const rows: { id: string; lastAccessedAt: Date | null; lastAccessedBy: string | null; updatedAt: Date }[] = await prisma[model].findMany({
    where: { id: { in: unique } },
    select: { id: true, lastAccessedAt: true, lastAccessedBy: true, updatedAt: true },
  });
  const due = new Set(idsNeedingAccessUpdate(rows, by, now));
  for (const row of rows) {
    if (!due.has(row.id)) continue;
    // Passing updatedAt explicitly keeps Prisma's @updatedAt from moving "Date Modified".
    await prisma[model].update({
      where: { id: row.id },
      data: { lastAccessedAt: now, lastAccessedBy: by, updatedAt: row.updatedAt },
    });
  }
}

/** Records that `ids` (File rows) were accessed. Never throws. */
export async function recordFileAccess(prisma: PrismaLike, ids: string[], by: FileAccessor, now: Date = new Date()): Promise<void> {
  try {
    await record(prisma, "file", ids, by, now);
  } catch (err) {
    console.warn("[file-access] could not record file access:", err instanceof Error ? err.message : err);
  }
}

/** Records that `ids` (AgentToolFile rows) were accessed. Never throws. */
export async function recordAgentToolFileAccess(prisma: PrismaLike, ids: string[], by: FileAccessor, now: Date = new Date()): Promise<void> {
  try {
    await record(prisma, "agentToolFile", ids, by, now);
  } catch (err) {
    console.warn("[file-access] could not record Agent tools file access:", err instanceof Error ? err.message : err);
  }
}
