// Follow (or reattach to) a chat turn: its recorded events after `?after=<seq>` as
// server-sent events, live until the turn ends (src/lib/assistant-turns.ts). A client opening
// a conversation mid-turn subscribes from the conversation's `activeTurn.after`; one whose
// stream dropped resumes from the last `seq` it saw. Either way each event arrives once.
// Closing this stream never affects the turn.
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { findConversation } from "@/lib/assistant-store";
import { turnEventsResponse } from "@/lib/assistant-turns";
import { prismaTurnStore } from "@/lib/assistant-turns-store";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string; turnId: string }> }) {
  const { id, turnId } = await params;
  const conversation = await findConversation(id, await callerUserId(req));
  if (!conversation) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  const turn = await prismaTurnStore.find(turnId);
  if (!turn || turn.conversationId !== id) return NextResponse.json({ error: "This reply is no longer available. Reload the conversation." }, { status: 404 });
  const after = Number(req.nextUrl.searchParams.get("after") ?? "0");
  return turnEventsResponse(prismaTurnStore, turnId, Number.isFinite(after) && after > 0 ? after : 0, req.signal);
}
