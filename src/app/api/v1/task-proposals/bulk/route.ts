import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { bulkProposalAction } from "@/lib/task-suggestions-store";
import { readJsonObject } from "../_body";

// POST /api/v1/task-proposals/bulk { ids, action, reason?, start? } — see src/lib/api-endpoints.ts.
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await bulkProposalAction(body, auth.apiKey.createdByUserId);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
