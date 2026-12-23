import { NextRequest, NextResponse } from "next/server";
import { listInbox } from "@/lib/inbox-store";
import { callerUserId } from "@/lib/assistant-http";

export const dynamic = "force-dynamic";

// GET /api/inbox?type=&agent=&workload=&repo=&unread=&limit= — the Inbox page's list (polled to
// stay live): every item that needs the caller (their pending chat actions included) and the agents' updates, with read
// flags, the chip counts, the "From" sources and the Workload / Repository options. Same service
// layer (src/lib/inbox-store.ts) as /api/v1/inbox and the MCP list_inbox tool.
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const result = await listInbox(
    {
      type: q.get("type") ?? undefined,
      agent: q.get("agent") ?? undefined,
      workload: q.get("workload") ?? undefined,
      repo: q.get("repo") ?? undefined,
      unread: q.get("unread") ?? undefined,
      limit: q.get("limit") ?? undefined,
    },
    undefined,
    { userId: await callerUserId(req) },
  );
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { headers: { "Cache-Control": "no-store" } });
}
