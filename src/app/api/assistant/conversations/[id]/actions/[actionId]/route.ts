// Approve or reject one action the assistant prepared (bulk task creation, multi-task edits,
// deleting or cancelling). The shared decision path (src/lib/chat-action-decisions.ts — also
// the Inbox's chat_action items) claims it atomically, so a second decider (another tab, the
// Inbox) gets 409; approving executes it through the same services as the UI/MCP. The outcome
// and the assistant's follow-up run as a background turn (like a message: see
// …/messages/route.ts) and stream back as server-sent events.
import { NextRequest, NextResponse } from "next/server";
import { backgroundTurnResponse, callerUserId } from "@/lib/assistant-http";
import { requestOrigin } from "@/lib/request-origin";
import { prepareChatDecision, runChatDecision } from "@/lib/chat-action-decisions";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; actionId: string }> }) {
  const { id, actionId } = await params;
  const userId = await callerUserId(req);
  const body = (await req.json().catch(() => ({}))) as { decision?: unknown };
  if (body.decision !== "approve" && body.decision !== "reject") {
    return NextResponse.json({ error: "'decision' must be \"approve\" or \"reject\"" }, { status: 400 });
  }
  const decision = body.decision;
  const prepared = await prepareChatDecision({ conversationId: id, actionIds: [actionId], userId });
  if (!prepared.ok) return NextResponse.json({ error: prepared.message, code: prepared.code }, { status: prepared.status });
  const origin = requestOrigin(req);
  return backgroundTurnResponse(req, (onTurnStarted) => runChatDecision(prepared.value, { decision, userId, origin, onTurnStarted }));
}
