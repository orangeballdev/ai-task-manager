import { NextRequest, NextResponse } from "next/server";
import { listSuggestions, updateSuggestionSettings, type SuggestionServiceResult } from "@/lib/rule-suggestions-store";

// The Suggestions page: rule suggestions from repeated review feedback. Same service layer
// (src/lib/rule-suggestions-store.ts) as /api/v1/suggestions and the MCP suggestion tools.

function respond<T>(result: SuggestionServiceResult<T>): NextResponse {
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

// GET /api/suggestions?status=pending|snoozed|accepted|dismissed|all → { settings, suggestions }
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  return respond(await listSuggestions({ status: q.get("status") ?? undefined, limit: q.get("limit") ?? undefined }));
}

// PATCH /api/suggestions { enabled?, threshold? }
export async function PATCH(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
  return respond(await updateSuggestionSettings(body as Record<string, unknown>));
}
