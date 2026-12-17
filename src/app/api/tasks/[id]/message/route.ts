import { NextRequest, NextResponse } from "next/server";
import { sendTaskMessage } from "@/lib/task-actions";
import { validateMessageAttachments } from "@/lib/attachments";
import { parseFollowUpSettings } from "@/lib/follow-up-settings";

// The task-detail chat box. See sendTaskMessage() in src/lib/task-actions.ts for what
// happens in each task state (shared with the MCP `send_task_message` tool).
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // memberId (team tasks): address the message to one member — see sendTaskMessage().
  // attachments: files already uploaded through POST /api/tasks/attachments; only ones
  // inside the attachments directory are accepted.
  // settings: provider / model / effort for a follow-up to a finished task (the composer's cog).
  const { content, memberId, attachments, settings } = await req.json() as { content: string; memberId?: string | null; attachments?: unknown; settings?: unknown };

  const result = await sendTaskMessage(id, content, {
    member: memberId,
    attachments: validateMessageAttachments(attachments),
    settings: parseFollowUpSettings(settings),
  });
  if (!result.ok) {
    const error = result.code === "not_found" ? "not found" : result.message;
    return NextResponse.json({ error }, { status: result.status });
  }

  const outcome = result.value;
  if (outcome.mode === "sent") return NextResponse.json({ ok: true, id: outcome.messageId });
  if (outcome.mode === "queued") return NextResponse.json({ ok: true, queued: true });
  return NextResponse.json({ ok: true, requeued: true });
}
