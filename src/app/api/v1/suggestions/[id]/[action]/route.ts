import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { runSuggestionAction } from "@/lib/rule-suggestions-store";

// POST /api/v1/suggestions/{id}/accept | dismiss | snooze — see src/lib/api-endpoints.ts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; action: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id, action } = await params;
  const raw = await req.text();
  let body: unknown = {};
  if (raw.trim()) {
    try { body = JSON.parse(raw); } catch { return apiError(400, "Request body must be JSON.", "invalid_request"); }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await runSuggestionAction(id, action, body as Record<string, unknown>, auth.apiKey.createdByUserId);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
