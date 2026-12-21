import { NextRequest, NextResponse } from "next/server";
import { loadShellData } from "@/lib/shell-store";
import { callerUserId } from "@/lib/assistant-http";

export const dynamic = "force-dynamic";

// GET /api/shell — what the app shell's sidebar shows: Recent tasks (status word, needs-you
// dot), the Inbox "needs you" count, the task count, this month's spend and the enabled
// workloads, plus the caller's pending assistant-chat approvals (the Assistant badge, also
// counted in "needs you"). The root layout renders the first copy; the sidebar polls this to stay live.
export async function GET(req: NextRequest) {
  return NextResponse.json(await loadShellData(await callerUserId(req)), { headers: { "Cache-Control": "no-store" } });
}
