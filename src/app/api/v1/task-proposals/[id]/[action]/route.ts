import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { runProposalAction } from "@/lib/task-suggestions-store";
import { readJsonObject } from "../../_body";

// POST /api/v1/task-proposals/{id}/accept | dismiss | request-changes — see src/lib/api-endpoints.ts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; action: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id, action } = await params;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await runProposalAction(id, action, body, auth.apiKey.createdByUserId);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
