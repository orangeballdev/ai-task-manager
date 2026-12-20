import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { runProposalAction } from "@/lib/task-suggestions-store";

// POST /api/task-proposals/{id}/accept { title?, description?, start? } | dismiss { reason? }
// (the Suggested page). An accepted task is owned by the signed-in user, like a new task.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; action: string }> }) {
  const { id, action } = await params;
  const body = await req.json().catch(() => ({}));
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await runProposalAction(id, action, body as Record<string, unknown>, userId);
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
