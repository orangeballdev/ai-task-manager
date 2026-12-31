import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { listAgentInbox } from "@/lib/inbox-store";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// GET /api/agents/{id}/inbox — the agent page's Inbox tab (polled to stay live): its flagged runs,
// questions and latest update. Decided like Inbox items, through POST /api/inbox/decide.
export async function GET(req: NextRequest, { params }: Params) {
  const items = await listAgentInbox((await params).id, undefined, { userId: await callerUserId(req) });
  return NextResponse.json({ items }, { headers: { "Cache-Control": "no-store" } });
}
