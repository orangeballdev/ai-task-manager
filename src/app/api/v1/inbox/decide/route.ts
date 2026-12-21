import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { decideInboxItem } from "@/lib/inbox-store";
import { readJsonObject } from "../../task-proposals/_body";

// Public API — decide one Inbox item: { id, decision: "approve" | "reject" | "reply", feedback? }.
// Same as the Inbox page's buttons and the MCP decide_inbox_item tool.
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await decideInboxItem(body, { userId: auth.apiKey.createdByUserId, via: `API · ${auth.apiKey.name}` });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
