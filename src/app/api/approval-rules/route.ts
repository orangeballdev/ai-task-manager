import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { createApprovalRule, listApprovalRules } from "@/lib/approval-rules-store";

// GET /api/approval-rules?scope=global|agent&agentId=&action= — the agent page's Rules & Permissions tab and
// Settings → Approvals. POST creates a rule. Same service layer as /api/v1/approval-rules and MCP.
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const result = await listApprovalRules({
    scope: q.get("scope") ?? undefined,
    repoUrl: q.get("repoUrl") ?? undefined,
    agentId: q.get("agentId") ?? undefined,
    action: q.get("action") ?? undefined,
  });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await createApprovalRule(body, userId);
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { status: 201 });
}
