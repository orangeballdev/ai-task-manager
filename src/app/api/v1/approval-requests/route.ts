import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { listApprovalRequests } from "@/lib/approval-rules-store";

// Public API — the approval decisions log: every request an approval rule raised, what would
// happen, why, and how it was decided. Documented in src/lib/api-endpoints.ts.
export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const q = req.nextUrl.searchParams;
  const result = await listApprovalRequests({
    status: q.get("status") ?? undefined,
    taskId: q.get("taskId") ?? undefined,
    agentId: q.get("agentId") ?? undefined,
    repoUrl: q.get("repoUrl") ?? undefined,
    action: q.get("action") ?? undefined,
    limit: q.get("limit") ?? undefined,
  });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
