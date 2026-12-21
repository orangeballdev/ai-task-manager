import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { createAgent, listAgents } from "@/lib/agents-store";

// The Agents page. Same service layer (src/lib/agents-store.ts) as /api/v1/agents and the MCP agent tools.

// GET /api/agents?status=… → agents with spend, next wake and last cycle
export async function GET(req: NextRequest) {
  const result = await listAgents({ status: req.nextUrl.searchParams.get("status") ?? undefined });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

// POST /api/agents { name, goal, … } → the new agent (owned by the signed-in account)
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await createAgent(body, userId);
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { status: 201 });
}
