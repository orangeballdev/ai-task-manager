import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { restoreInstructionVersion } from "@/lib/agent-self-review-store";

// POST /api/agents/{id}/instructions/restore { versionId } — bring back an earlier version (saved as a new one).
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const body = await req.json().catch(() => null);
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await restoreInstructionVersion((await params).id, (body as { versionId?: unknown } | null)?.versionId, userId ?? "ui");
  return result.ok ? NextResponse.json(result.value) : NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
}
