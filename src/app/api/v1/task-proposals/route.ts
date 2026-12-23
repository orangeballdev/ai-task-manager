import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { listProposals } from "@/lib/task-suggestions-store";

// Public API — suggested tasks proposed by agents. Same service layer as the
// agent page's Approvals tab and the MCP proposal tools. Documented in src/lib/api-endpoints.ts; keep in sync.
export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const q = req.nextUrl.searchParams;
  const result = await listProposals({ status: q.get("status") ?? undefined, repoUrl: q.get("repoUrl") ?? undefined, agentId: q.get("agentId") ?? undefined, limit: q.get("limit") ?? undefined });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
