// The caller's chat history settings (src/lib/assistant-history.ts): auto-delete chats
// not active for N days (null = never, the default). Stored per user in the Setting table
// and applied whenever the chat list loads (GET /api/assistant/conversations).
import { NextRequest, NextResponse } from "next/server";
import { callerUserId } from "@/lib/assistant-http";
import { MAX_HISTORY_DAYS, parseAutoDeleteInput } from "@/lib/assistant-history";
import { applyAutoDelete, getAutoDeleteDays, setAutoDeleteDays } from "@/lib/assistant-history-store";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return NextResponse.json({ autoDeleteDays: await getAutoDeleteDays(await callerUserId(req)) });
}

/** `{ autoDeleteDays: number | null }` → saved, and applied at once → `{ autoDeleteDays, autoDeleted, autoDeletedIds }`. */
export async function PUT(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { autoDeleteDays?: unknown };
  const days = parseAutoDeleteInput(body.autoDeleteDays);
  if (days === undefined) {
    return NextResponse.json({ error: `'autoDeleteDays' must be null (never) or a whole number of days from 1 to ${MAX_HISTORY_DAYS}.` }, { status: 400 });
  }
  const userId = await callerUserId(req);
  await setAutoDeleteDays(userId, days);
  const { deleted } = await applyAutoDelete(userId);
  return NextResponse.json({ autoDeleteDays: days, autoDeleted: deleted.length, autoDeletedIds: deleted });
}
