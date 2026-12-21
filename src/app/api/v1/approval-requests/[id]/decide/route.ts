import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { decideApprovalRequest } from "@/lib/task-actions";
import { readJsonObject } from "../../../task-proposals/_body";

type Params = { params: Promise<{ id: string }> };

// Public API — decide one pending approval request: { decision: "approve" | "reject", note? }.
// A rejection needs a note (it goes back to the agent). Same as the Inbox's Approve / Reject.
export async function POST(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const note = typeof body.note === "string" ? body.note : null;
  if (body.decision === "reject" && !note?.trim()) return apiError(400, "A rejection needs a 'note' — the agent gets your reason.", "invalid_request");
  const result = await decideApprovalRequest((await params).id, body.decision as "approve" | "reject", note, {
    userId: auth.apiKey.createdByUserId ?? null,
    via: `API · ${auth.apiKey.name}`,
  });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
