import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { startSuggestionScan } from "@/lib/task-suggestions-store";
import { readJsonObject } from "../_body";

// POST /api/v1/task-proposals/scan { repoUrl } — start a suggested-task scan now. See src/lib/api-endpoints.ts.
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await startSuggestionScan(body.repoUrl, { trigger: "manual", createdByUserId: auth.apiKey.createdByUserId });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value }, { status: 201 });
}
