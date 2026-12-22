// Loads the scheduled tasks page's recurring templates with what the list needs beside them:
// each one's project (src/lib/schedule-projects.ts), its latest run and 30-day run counts, and
// the server's time zone (the worker evaluates crons there). Used by /tasks and by
// GET /api/tasks?type=recurring-schedules, which the page polls. A fixed number of queries
// whatever the number of schedules: never one per schedule.
import { prisma } from "@/lib/db";
import { getSavedRepos } from "@/lib/repos";
import { parseStoredRepos } from "@/lib/agents";
import { projectForTask, type ProjectRepo, type ScheduleProject } from "@/lib/schedule-projects";
import type { ScheduleLastRun } from "@/lib/schedule-list";
import type { Task } from "@/lib/types";

export interface RunStats { completed: number; failed: number; total: number }

export type ScheduleTemplate = Task & {
  project: ScheduleProject;
  lastRun: ScheduleLastRun | null;
  /** Runs in the last 30 days. */
  stats: RunStats | null;
};

export interface RecurringSchedulesData {
  templates: ScheduleTemplate[];
  /** IANA zone the server (and so the worker's cron maths) runs in. */
  timeZone: string;
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : d);

export async function loadRecurringSchedules(): Promise<RecurringSchedulesData> {
  const [templates, savedRepos] = await Promise.all([
    prisma.task.findMany({
      where: { isRecurringTemplate: true },
      include: { repos: true, aiProvider: { select: { name: true, type: true, model: true } } },
      orderBy: [{ isEnabled: "desc" }, { createdAt: "desc" }],
    }),
    getSavedRepos(),
  ]);
  const ids = templates.map((t: { id: string }) => t.id);
  const agentIds = [...new Set(templates.map((t: { agentId: string | null }) => t.agentId).filter((id: string | null): id is string => !!id))];

  const [lastRuns, stats, agents] = await Promise.all([
    // The newest run of every template, in one query.
    ids.length
      ? prisma.task.findMany({
          where: { recurringTemplateId: { in: ids } },
          orderBy: { createdAt: "desc" },
          distinct: ["recurringTemplateId"],
          select: { id: true, recurringTemplateId: true, status: true, createdAt: true, updatedAt: true },
        })
      : Promise.resolve([]),
    ids.length
      ? prisma.task.groupBy({
          by: ["recurringTemplateId", "status"],
          where: { recurringTemplateId: { in: ids }, createdAt: { gte: new Date(Date.now() - THIRTY_DAYS_MS) } },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    agentIds.length
      ? prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, repos: true } })
      : Promise.resolve([]),
  ]);

  const lastByTemplate = new Map<string, ScheduleLastRun>();
  for (const r of lastRuns as { id: string; recurringTemplateId: string | null; status: string; createdAt: Date; updatedAt: Date }[]) {
    if (r.recurringTemplateId) lastByTemplate.set(r.recurringTemplateId, { id: r.id, status: r.status, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) });
  }

  const statsByTemplate = new Map<string, RunStats>();
  for (const row of stats as { recurringTemplateId: string | null; status: string; _count: { _all: number } }[]) {
    if (!row.recurringTemplateId) continue;
    const s = statsByTemplate.get(row.recurringTemplateId) ?? { completed: 0, failed: 0, total: 0 };
    const n = row._count._all;
    s.total += n;
    if (row.status === "completed" || row.status === "no_changes") s.completed += n;
    else if (row.status === "failed" || row.status === "killed" || row.status === "timedout") s.failed += n;
    statsByTemplate.set(row.recurringTemplateId, s);
  }

  const agentRepos = new Map<string, ProjectRepo[]>(
    (agents as { id: string; repos: string | null }[]).map((a) => [a.id, parseStoredRepos(a.repos)]),
  );

  return {
    timeZone: serverTimeZone(),
    templates: templates.map((t: Task & { agentId: string | null }) => ({
      ...t,
      project: projectForTask(t, savedRepos, agentRepos),
      lastRun: lastByTemplate.get(t.id) ?? null,
      stats: statsByTemplate.get(t.id) ?? null,
    })) as ScheduleTemplate[],
  };
}
