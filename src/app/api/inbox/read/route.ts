import { NextRequest, NextResponse } from "next/server";
import { markInboxRead } from "@/lib/inbox-store";
import { callerUserId } from "@/lib/assistant-http";

// POST /api/inbox/read { ids: string[], read?: boolean } — the Inbox page marks items read when
// they're opened (and "Mark all as read"), or unread again ("Mark unread", u). Stored per user
// (InboxRead), so every tab and device agrees. Same service layer as /api/v1/inbox/read.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  const result = await markInboxRead(body, { userId: await callerUserId(req) });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
