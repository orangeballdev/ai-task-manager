import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { pinRecentTask, unpinRecentTask, type RecentResult } from "@/lib/recent-store";

// Public API — pin (POST) or unpin (DELETE) a task at the top of Recent for the API key's
// account. Same service layer as the Home grid and the MCP pin_item / unpin_item tools
// (src/lib/recent-store.ts). Documented in src/lib/api-endpoints.ts; keep the two in sync.

function respond<T>(result: RecentResult<T>): NextResponse {
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

type Params = { params: Promise<{ taskId: string }> };

export async function POST(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { taskId } = await params;
  return respond(await pinRecentTask(auth.apiKey.createdByUserId, taskId));
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { taskId } = await params;
  return respond(await unpinRecentTask(auth.apiKey.createdByUserId, taskId));
}
