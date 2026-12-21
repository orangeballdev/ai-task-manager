import { NextResponse } from "next/server";
import { loadShellData } from "@/lib/shell-store";

export const dynamic = "force-dynamic";

// GET /api/shell — what the app shell's sidebar shows: Recent tasks (status word, needs-you
// dot), the Inbox "needs you" count, the task count, this month's spend and the enabled
// workloads. The root layout renders the first copy; the sidebar polls this to stay live.
export async function GET() {
  return NextResponse.json(await loadShellData(), { headers: { "Cache-Control": "no-store" } });
}
