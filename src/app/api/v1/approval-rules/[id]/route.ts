import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { deleteApprovalRule, updateApprovalRule } from "@/lib/approval-rules-store";
import { readJsonObject } from "../../task-proposals/_body";

type Params = { params: Promise<{ id: string }> };

// PATCH / DELETE /api/v1/approval-rules/{id} — see src/lib/api-endpoints.ts.
export async function PATCH(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await updateApprovalRule((await params).id, body);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const result = await deleteApprovalRule((await params).id);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
