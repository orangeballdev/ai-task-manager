import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { buildDesignHandoff } from "@/lib/design-handoff";
import { listTaskOutputFiles } from "@/lib/design-handoff-runtime";

// GET /api/tasks/[id]/implement-design — the pre-filled coding task for "Implement this
// design" on a completed design task. The new-task page (/tasks/new?implementDesign=<id>)
// loads it into the form; submitting it posts `sourceTaskId` + `contextFiles` to POST
// /api/tasks, and the worker copies the design files into the new task's design/ folder.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const task = await prisma.task.findUnique({ where: { id }, include: { repos: true } });
  if (!task) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const files = await listTaskOutputFiles(prisma, id);
  const plan = buildDesignHandoff(task, files.map((f) => f.path));
  if (!plan.ok) return NextResponse.json({ error: plan.message }, { status: 400 });
  return NextResponse.json(plan.draft);
}
