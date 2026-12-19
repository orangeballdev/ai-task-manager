import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { ISSUE_TASK_INTEGRATION_ID } from "@/lib/issue-tasks-runtime";
import { issueOutcome } from "@/lib/issue-tasks";

// The GitHub issues the integration's "Issues → tasks" capability turned into tasks, with
// each task's state and whether its outcome has been commented on the issue.

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (id !== ISSUE_TASK_INTEGRATION_ID) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const tracks = await prisma.issueTaskTrack.findMany({
    where: { integrationId: id },
    orderBy: [{ createdAt: "desc" }],
    take: 100,
  });
  const taskIds = tracks.map((t: { taskId: string | null }) => t.taskId).filter((x: string | null): x is string => !!x);
  const tasks = taskIds.length
    ? await prisma.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, status: true, prUrl: true, prUrls: true } })
    : [];
  const taskById = new Map<string, { id: string; status: string; prUrl: string | null; prUrls: string | null }>(
    tasks.map((t: { id: string; status: string; prUrl: string | null; prUrls: string | null }) => [t.id, t]),
  );
  return NextResponse.json(
    tracks.map((t: {
      id: string; repoUrl: string; issueNumber: number; issueUrl: string; title: string; taskId: string | null;
      reportedState: string | null; reportedAt: Date | null; lastError: string | null; createdAt: Date;
    }) => {
      const task = t.taskId ? taskById.get(t.taskId) : undefined;
      const outcome = task ? issueOutcome(task) : null;
      return {
        id: t.id,
        repoUrl: t.repoUrl,
        issueNumber: t.issueNumber,
        issueUrl: t.issueUrl,
        title: t.title,
        taskId: task ? task.id : null,
        taskStatus: task?.status ?? null,
        outcome: outcome?.kind ?? null,
        prUrls: outcome?.kind === "pr" ? outcome.prUrls : [],
        reportedAt: t.reportedAt,
        lastError: t.lastError,
        createdAt: t.createdAt,
      };
    }),
  );
}
