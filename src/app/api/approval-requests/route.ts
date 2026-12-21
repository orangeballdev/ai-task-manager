import { NextRequest, NextResponse } from "next/server";
import { listApprovalRequests } from "@/lib/approval-rules-store";

// GET /api/approval-requests?status=&taskId=&agentId=&repoUrl=&action=&limit= — the approval
// decisions log (every request a rule raised and how it was decided).
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const result = await listApprovalRequests({
    status: q.get("status") ?? undefined,
    taskId: q.get("taskId") ?? undefined,
    agentId: q.get("agentId") ?? undefined,
    repoUrl: q.get("repoUrl") ?? undefined,
    action: q.get("action") ?? undefined,
    limit: q.get("limit") ?? undefined,
  });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
