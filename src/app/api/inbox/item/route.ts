import { NextRequest, NextResponse } from "next/server";
import { getInboxItem } from "@/lib/inbox-store";
import { callerUserId } from "@/lib/assistant-http";

export const dynamic = "force-dynamic";

// GET /api/inbox/item?id=review:<taskId> — one open Inbox item in full for the Inbox page: the
// list (GET /api/inbox) sends each task's result as a preview, and "Show full result" fetches
// it whole from here. Read-only (doesn't mark it read). Same service layer as
// GET /api/v1/inbox/{id} and the MCP get_inbox_item tool (src/lib/inbox-store.ts).
export async function GET(req: NextRequest) {
  const result = await getInboxItem(req.nextUrl.searchParams.get("id") ?? undefined, undefined, { userId: await callerUserId(req) });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { headers: { "Cache-Control": "no-store" } });
}
