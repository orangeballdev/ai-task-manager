import { NextRequest, NextResponse } from "next/server";
import { listTaskOutputViewer } from "@/lib/task-output-viewer-runtime";

// GET /api/tasks/[id]/output-files — the task's output files for the task page's embedded
// viewer: the newest saved run in Files (plus remote-only files), or the live workspace
// output/ while the task is still running. Each file carries the inline/download URL of the
// existing endpoint that serves it (/api/files/[id]/download, /api/tasks/[id]/files/raw,
// /api/tasks/[id]/remote-files), so this route only lists — it never serves bytes. Behind the
// session like the other task file routes.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const listing = await listTaskOutputViewer(id);
  if (!listing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(listing, { headers: { "Cache-Control": "no-store" } });
}
