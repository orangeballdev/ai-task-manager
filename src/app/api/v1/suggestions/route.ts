import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { listSuggestions, updateSuggestionSettings, type SuggestionServiceResult } from "@/lib/rule-suggestions-store";

// Public API — rule suggestions: repeated request-changes feedback grouped into a suggested
// permanent rule. Same service layer as the Suggestions page and the MCP suggestion tools.
// Documented in src/lib/api-endpoints.ts; keep the two in sync.

function respond<T>(result: SuggestionServiceResult<T>): NextResponse {
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const q = req.nextUrl.searchParams;
  return respond(await listSuggestions({ status: q.get("status") ?? undefined, limit: q.get("limit") ?? undefined }));
}

export async function PATCH(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  return respond(await updateSuggestionSettings(body as Record<string, unknown>));
}
