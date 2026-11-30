import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { deleteByStatusWhere, isDeleteByStatusChoice } from "@/lib/task-cleanup";
import { planTaskOutputDeletion } from "@/lib/task-cleanup-store";

const MAX_IDS = 5000;

// POST /api/tasks/output-summary  { ids } | { status }
// What "Also delete their output files" in a delete dialog would remove: { files, bytes,
// keptProtected } (protected files are never deleted). Read-only.
export async function POST(req: NextRequest) {
  let body: { ids?: unknown; status?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  let ids: string[];
  if (Array.isArray(body.ids)) {
    if (body.ids.some((id) => typeof id !== "string") || body.ids.length > MAX_IDS) {
      return NextResponse.json({ error: "`ids` must be an array of task ids" }, { status: 400 });
    }
    ids = body.ids as string[];
  } else if (isDeleteByStatusChoice(body.status)) {
    ids = (await prisma.task.findMany({ where: deleteByStatusWhere(body.status), select: { id: true } })).map((t: { id: string }) => t.id);
  } else {
    return NextResponse.json({ error: "Pass `ids` or a valid `status`" }, { status: 400 });
  }
  const plan = await planTaskOutputDeletion(prisma, ids);
  return NextResponse.json({ files: plan.files, bytes: plan.bytes, keptProtected: plan.keptProtected });
}
