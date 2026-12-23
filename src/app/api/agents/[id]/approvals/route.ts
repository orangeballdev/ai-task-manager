import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { listAgentApprovals } from "@/lib/inbox-store";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// GET /api/agents/{id}/approvals — the agent page's Approvals tab (polled to stay live): the
// tasks it proposes and plans, which aren't in the Inbox, and its other approvals, which are.
// Decided like Inbox items, through POST /api/inbox/decide.
export async function GET(req: NextRequest, { params }: Params) {
  const items = await listAgentApprovals((await params).id, undefined, { userId: await callerUserId(req) });
  return NextResponse.json({ items }, { headers: { "Cache-Control": "no-store" } });
}
