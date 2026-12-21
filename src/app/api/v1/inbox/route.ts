import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { listInbox } from "@/lib/inbox-store";

// Public API — the Inbox: everything that needs a human (team stage approvals, tool requests,
// finished tasks to review, agent proposals). Same service layer as the Inbox page and the MCP
// list_inbox tool (src/lib/inbox-store.ts). Documented in src/lib/api-endpoints.ts.
export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const q = req.nextUrl.searchParams;
  const result = await listInbox({
    type: q.get("type") ?? undefined,
    agent: q.get("agent") ?? undefined,
    task: q.get("task") ?? undefined,
    status: q.get("status") ?? undefined,
    limit: q.get("limit") ?? undefined,
  });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  const v = result.value;
  return NextResponse.json({ data: v.items, needsYou: v.needsYou, counts: v.counts, sources: v.sources, total: v.total });
}
