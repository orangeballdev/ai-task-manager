import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { decideSuggestion, getSuggestion } from "@/lib/agent-self-review-store";
import { readJsonObject } from "../../../../task-proposals/_body";

type Params = { params: Promise<{ id: string; suggestionId: string }> };

// GET / POST /api/v1/agents/{id}/suggestions/{suggestionId} — one self-review suggestion; decide it
// with { decision: "approve" | "reject", text?, reason? }. See src/lib/api-endpoints.ts.
export async function GET(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id, suggestionId } = await params;
  const found = await getSuggestion(suggestionId);
  if (!found.ok) return apiError(found.status, found.message, found.code);
  if (found.value.agentId !== id) return apiError(404, "No such suggestion for this agent.", "not_found");
  return NextResponse.json({ data: found.value });
}

export async function POST(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id, suggestionId } = await params;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const found = await getSuggestion(suggestionId);
  if (!found.ok) return apiError(found.status, found.message, found.code);
  if (found.value.agentId !== id) return apiError(404, "No such suggestion for this agent.", "not_found");
  const result = await decideSuggestion(suggestionId, body, auth.apiKey.createdByUserId ?? "api");
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
