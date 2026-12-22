import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { decideApprovalRequest } from "@/lib/task-actions";

type Params = { params: Promise<{ id: string }> };

// POST /api/approval-requests/[id]/decide { decision: "approve" | "reject", note?, alwaysAllow? } —
// the task page's Approvals tab. A rejection needs a note: it goes back to the agent. alwaysAllow
// (with approve, external tools only) also adds a rule allowing that tool.
export async function POST(req: NextRequest, { params }: Params) {
  const body = await req.json().catch(() => null) as { decision?: unknown; note?: unknown; alwaysAllow?: unknown } | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  const note = typeof body.note === "string" ? body.note : null;
  if (body.decision === "reject" && !note?.trim()) return NextResponse.json({ error: "Say why you're rejecting it — the agent gets your reason." }, { status: 400 });
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await decideApprovalRequest((await params).id, body.decision as "approve" | "reject", note, { userId, via: "Task page", alwaysAllow: body.alwaysAllow === true });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
