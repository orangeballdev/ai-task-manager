import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { createRunsFromTemplate } from "@/lib/task-actions";

// POST /api/tasks/bulk-run-now — trigger N instances of each selected recurring template
export async function POST(req: NextRequest) {
  const body = await req.json() as { ids: string[]; count?: number };
  const { ids, count = 1 } = body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return NextResponse.json({ error: "ids array is required" }, { status: 400 });
  }

  const templates = await prisma.task.findMany({
    where: { id: { in: ids }, isRecurringTemplate: true },
    include: { repos: true },
  });

  const taskIds: string[] = [];
  for (const template of templates) {
    // Same run fields as the cron and "Run now"; count is clamped to 1–50 per template.
    const runs = await createRunsFromTemplate(template, count);
    taskIds.push(...runs.map((r) => r.id));
  }

  return NextResponse.json({ ok: true, count: taskIds.length, taskIds });
}
