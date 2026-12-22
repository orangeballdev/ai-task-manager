import { NextRequest, NextResponse } from "next/server";
import { runTemplateNow } from "@/lib/task-actions";

// "Run now" on a recurring template: creates runs of it straight away (body { count: N },
// capped at 50). The schedule itself is left alone — a paused template stays paused, and
// lastScheduledAt / runCount / maxRuns don't change. Shared with the worker's cron and
// start_task via createRunsFromTemplate() in src/lib/task-actions.ts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  let count = 1;
  const body = (await req.json().catch(() => ({}))) as { count?: unknown };
  if (typeof body?.count === "number" && body.count > 0) count = body.count;

  const result = await runTemplateNow(id, count);
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });

  const taskIds = result.value.runs.map((r) => r.id);
  return NextResponse.json({ ok: true, count: taskIds.length, taskIds });
}
