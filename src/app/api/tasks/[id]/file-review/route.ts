import { NextRequest, NextResponse } from "next/server";
import { reviewTaskFiles } from "@/lib/task-actions";
import type { FileReviewInput } from "@/lib/file-review";

// POST /api/tasks/[id]/file-review { files: [{ file, decision: "approved" | "changes_requested", comment? }] }
// Per-deliverable review (Files section, also MCP review_task `files`). Requesting changes
// re-queues the task with the comments; approving every deliverable moves it to Done.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { files?: unknown } | null;
  if (!body || !Array.isArray(body.files)) return NextResponse.json({ error: "Body must be { files: [...] }.", field: "files" }, { status: 400 });
  const result = await reviewTaskFiles(id, body.files as FileReviewInput[]);
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
  return NextResponse.json({
    ok: true,
    allApproved: result.value.allApproved,
    requeued: result.value.requeued,
    resumeStage: result.value.resumeStage,
    fileReviews: JSON.parse(result.value.task.fileReviews ?? "{}"),
  });
}
