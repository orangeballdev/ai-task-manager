import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { getInboxItem } from "@/lib/inbox-store";

type Params = { params: Promise<{ id: string }> };

// GET /api/v1/inbox/{id} — one open Inbox item in full (body, preview, source agent/task,
// actions, which decisions need feedback and its read flag — reading it doesn't mark it read). Same service layer as the MCP get_inbox_item tool
// (src/lib/inbox-store.ts). Documented in src/lib/api-endpoints.ts.
export async function GET(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const raw = (await params).id;
  let id = raw;
  try { id = decodeURIComponent(raw); } catch { /* keep as given */ }
  const result = await getInboxItem(id, undefined, { userId: auth.apiKey.createdByUserId });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
