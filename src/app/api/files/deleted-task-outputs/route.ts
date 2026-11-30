import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { deleteOutputRows, planDeletedTaskOutputsCleanup } from "@/lib/task-cleanup-store";

// Output folders whose task has been deleted (they stay in Files → Task outputs).
// GET    → { folders, files, bytes, keptProtected } — what a clean-up would remove
// DELETE → removes them, keeping protected files and the folders that hold them
export async function GET() {
  const plan = await planDeletedTaskOutputsCleanup(prisma);
  return NextResponse.json({ folders: plan.folders, files: plan.files, bytes: plan.bytes, keptProtected: plan.keptProtected });
}

export async function DELETE() {
  try {
    const plan = await planDeletedTaskOutputsCleanup(prisma);
    await deleteOutputRows(prisma, plan);
    return NextResponse.json({ files: plan.files, bytes: plan.bytes, keptProtected: plan.keptProtected });
  } catch (error) {
    console.error("Failed to clean up outputs of deleted tasks:", error);
    return NextResponse.json({ error: "Failed to clean up outputs of deleted tasks" }, { status: 500 });
  }
}
