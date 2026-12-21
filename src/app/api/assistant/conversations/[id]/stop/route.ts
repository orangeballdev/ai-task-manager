// Stop: the only way a running chat turn is cancelled (leaving the page doesn't). The model
// call is aborted and the turn ends "cancelled", keeping what it produced so far; its
// subscribers get `done` (stopReason "stopped") and `turn_end`. Works whichever process runs
// the turn (stopTurn() in src/lib/assistant-turns.ts). → { stopped: boolean }
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { findConversation } from "@/lib/assistant-store";
import { stopTurn } from "@/lib/assistant-turns";
import { prismaTurnStore } from "@/lib/assistant-turns-store";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const conversation = await findConversation(id, await callerUserId(req));
  if (!conversation) return NextResponse.json({ error: "Conversation not found" }, { status: 404 });
  return NextResponse.json({ stopped: await stopTurn(prismaTurnStore, id) });
}
