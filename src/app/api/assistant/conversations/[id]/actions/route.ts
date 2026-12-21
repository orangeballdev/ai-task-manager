// Approve or reject several pending actions of a conversation at once — a grouped card's or the
// pending bar's "Approve all" / "Reject all": { decision, actionIds }. Same shared decision path
// as one card (src/lib/chat-action-decisions.ts): each action is claimed atomically (ones already
// decided elsewhere are skipped; 409 when none is left), they run in order, and the assistant
// reports on all of them in one follow-up reply, streamed back as server-sent events.
import { NextRequest, NextResponse } from "next/server";
import { backgroundTurnResponse, callerUserId } from "@/lib/assistant-http";
import { requestOrigin } from "@/lib/request-origin";
import { prepareChatDecision, runChatDecision } from "@/lib/chat-action-decisions";

export const dynamic = "force-dynamic";

/** At most this many actions per request. */
const MAX_BATCH = 100;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const userId = await callerUserId(req);
  const body = (await req.json().catch(() => ({}))) as { decision?: unknown; actionIds?: unknown };
  if (body.decision !== "approve" && body.decision !== "reject") {
    return NextResponse.json({ error: "'decision' must be \"approve\" or \"reject\"" }, { status: 400 });
  }
  if (!Array.isArray(body.actionIds) || !body.actionIds.length || body.actionIds.length > MAX_BATCH || !body.actionIds.every((x) => typeof x === "string")) {
    return NextResponse.json({ error: `'actionIds' must be a list of 1 to ${MAX_BATCH} action ids` }, { status: 400 });
  }
  const decision = body.decision;
  const prepared = await prepareChatDecision({ conversationId: id, actionIds: body.actionIds as string[], userId });
  if (!prepared.ok) return NextResponse.json({ error: prepared.message, code: prepared.code }, { status: prepared.status });
  const origin = requestOrigin(req);
  return backgroundTurnResponse(req, (onTurnStarted) => runChatDecision(prepared.value, { decision, userId, origin, onTurnStarted }));
}
