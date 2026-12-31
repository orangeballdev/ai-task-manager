import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { runningOnSameRepos } from "@/lib/immediate-start-store";
import { startTask } from "@/lib/task-actions";

// "Start immediately" on the task page and the board. GET says which running tasks share a
// repository with this one, for the confirmation; POST starts it. Everyone else uses the
// `immediate` flag of /api/v1/tasks/{id}/start and the start_task tool. The buttons differ in
// one way: a failed or stopped run carries on from its work, like Retry on the task page.
export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return NextResponse.json({ runningOnSameRepository: await runningOnSameRepos(prisma, id) });
}

export async function POST(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const result = await startTask(id, { immediate: true, continueWork: true });
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
  return NextResponse.json({ ok: true, task: result.value.task });
}
