import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { importRecentPins } from "@/lib/recent-store";

// POST /api/recent/pins/import { taskIds } — the one-time move of the pins a browser kept in
// localStorage (before pins were stored server-side) to the signed-in user's pins. Called by
// the Home grid when it finds the old key; see importRecentPins() in src/lib/recent-store.ts.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { taskIds?: unknown } | null;
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await importRecentPins(userId, body?.taskIds);
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
