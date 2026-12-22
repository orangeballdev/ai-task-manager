import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { decideInboxItem } from "@/lib/inbox-store";

// POST /api/inbox/decide { id, decision: "approve" | "reject" | "reply", feedback?, alwaysAllow? } —
// the Inbox page's buttons (alwaysAllow: "Always allow this tool", with approve). Carried out through the existing task / proposal actions (src/lib/inbox-store.ts).
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await decideInboxItem(body, { userId, via: "Inbox", alwaysAllow: (body as { alwaysAllow?: unknown }).alwaysAllow === true });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
