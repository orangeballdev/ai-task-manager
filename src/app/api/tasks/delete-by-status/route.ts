import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { deleteOutputRows, planTaskOutputDeletion, releaseTaskResourcesInBackground, resourcesOfTasks } from "@/lib/task-cleanup-store";
import { deleteTaskRows } from "@/lib/task-delete-store";
import { cleanWorkspacesInBackground } from "@/lib/workspace";
import { deleteByStatusWhere, isDeleteByStatusChoice } from "@/lib/task-cleanup";

// Body: { status, deleteOutputs? } — deleteOutputs also deletes their output files (protected ones stay).
export async function DELETE(req: NextRequest) {
  const { status, deleteOutputs } = await req.json() as { status?: unknown; deleteOutputs?: boolean };

  if (!isDeleteByStatusChoice(status)) {
    return NextResponse.json({ error: "Invalid status" }, { status: 400 });
  }

  const where = deleteByStatusWhere(status);

  const ids: string[] = (await prisma.task.findMany({ where, select: { id: true } })).map((t: { id: string }) => t.id);
  const resources = await resourcesOfTasks(prisma, { id: { in: ids } });
  if (deleteOutputs === true) await deleteOutputRows(prisma, await planTaskOutputDeletion(prisma, ids));
  const count = await deleteTaskRows(prisma, ids);
  cleanWorkspacesInBackground(ids);
  releaseTaskResourcesInBackground(prisma, resources);
  return NextResponse.json({ ok: true, count });
}
