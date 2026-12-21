import { NextRequest, NextResponse } from "next/server";
import { listProposals } from "@/lib/task-suggestions-store";

// The Suggested page: to-do tasks proposed by agents. Same service layer
// (src/lib/task-suggestions-store.ts) as /api/v1/task-proposals and the MCP proposal tools.

// GET /api/task-proposals?status=pending|accepted|dismissed|all&repoUrl=…&agentId=… → { pendingCount, proposals }
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const result = await listProposals({ status: q.get("status") ?? undefined, repoUrl: q.get("repoUrl") ?? undefined, agentId: q.get("agentId") ?? undefined, limit: q.get("limit") ?? undefined });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
