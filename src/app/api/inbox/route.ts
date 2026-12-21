import { NextRequest, NextResponse } from "next/server";
import { listInbox } from "@/lib/inbox-store";

export const dynamic = "force-dynamic";

// GET /api/inbox?type=&agent=&limit= — the Inbox page's list (polled to stay live): every item
// that needs the user, the chip counts and the "From" sources. Same service layer
// (src/lib/inbox-store.ts) as /api/v1/inbox and the MCP list_inbox tool.
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const result = await listInbox({ type: q.get("type") ?? undefined, agent: q.get("agent") ?? undefined, limit: q.get("limit") ?? undefined });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { headers: { "Cache-Control": "no-store" } });
}
