import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { listCycles, listCyclesPage } from "@/lib/agents-store";

// GET /api/v1/agents/{id}/cycles — the agent's cycle history, newest first. With compact=true:
// a page (limit, offset, status) of compact rows with the cost of each cycle and the total —
// the same as the MCP list_agent_cycles tool. See src/lib/api-endpoints.ts.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const sp = req.nextUrl.searchParams;
  const id = (await params).id;
  if (sp.get("compact") === "true") {
    const page = await listCyclesPage(id, { limit: sp.get("limit") ?? undefined, offset: sp.get("offset") ?? undefined, status: sp.get("status") ?? undefined });
    if (!page.ok) return apiError(page.status, page.message, page.code);
    return NextResponse.json({ data: page.value });
  }
  const result = await listCycles(id, { limit: sp.get("limit") ?? undefined });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
