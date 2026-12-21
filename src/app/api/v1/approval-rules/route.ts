import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { createApprovalRule, listApprovalRules } from "@/lib/approval-rules-store";
import { readJsonObject } from "../task-proposals/_body";

// Public API — approval rules (src/lib/approval-rules.ts): GET lists (filter by scope (global|agent),
// agentId, action), POST creates. Documented in src/lib/api-endpoints.ts.
export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const q = req.nextUrl.searchParams;
  const result = await listApprovalRules({
    scope: q.get("scope") ?? undefined,
    repoUrl: q.get("repoUrl") ?? undefined,
    agentId: q.get("agentId") ?? undefined,
    action: q.get("action") ?? undefined,
  });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await createApprovalRule(body, auth.apiKey.createdByUserId ?? null);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value }, { status: 201 });
}
