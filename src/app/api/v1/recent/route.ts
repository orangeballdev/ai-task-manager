import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { listRecent } from "@/lib/recent-store";

// Public API — what the sidebar's Recent list and Home's Recent grid show, for the account that
// created the API key (the shared "local" pins for a key with no account): pinned tasks first,
// then the latest. Same service layer as the Home page and the MCP list_recent tool
// (src/lib/recent-store.ts). Documented in src/lib/api-endpoints.ts; keep the two in sync.
export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const q = req.nextUrl.searchParams;
  const result = await listRecent(auth.apiKey.createdByUserId, {
    pinnedOnly: q.get("pinnedOnly") ?? undefined,
    limit: q.get("limit") ?? undefined,
  });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value.items, pinnedCount: result.value.pinnedCount });
}
