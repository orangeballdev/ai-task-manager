import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { decideSuggestion, getSuggestion } from "@/lib/agent-self-review-store";

type Params = { params: Promise<{ id: string; suggestionId: string }> };
const err = (r: { status: number; message: string; code: string }) => NextResponse.json({ error: r.message, code: r.code }, { status: r.status });

// POST /api/agents/{id}/suggestions/{suggestionId} { decision: "approve" | "reject", text?, reason? } —
// approve (optionally with edited text) or reject (optional reason) a self-review suggestion.
export async function POST(req: NextRequest, { params }: Params) {
  const { id, suggestionId } = await params;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Request body must be a JSON object.", code: "invalid_request" }, { status: 400 });
  const found = await getSuggestion(suggestionId);
  if (!found.ok || found.value.agentId !== id) return err(found.ok ? { status: 404, code: "not_found", message: "No such suggestion for this agent." } : found);
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await decideSuggestion(suggestionId, body, userId ?? "ui");
  return result.ok ? NextResponse.json(result.value) : err(result);
}
