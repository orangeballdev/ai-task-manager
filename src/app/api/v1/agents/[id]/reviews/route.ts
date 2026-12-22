import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { getSelfReview, runSelfReview } from "@/lib/agent-self-review-store";

type Params = { params: Promise<{ id: string }> };

// GET /api/v1/agents/{id}/reviews — self-review history, suggestions and instruction versions. See src/lib/api-endpoints.ts.
export async function GET(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const result = await getSelfReview((await params).id, { limit: req.nextUrl.searchParams.get("limit") ?? undefined });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

// POST /api/v1/agents/{id}/reviews — run a self-review now.
export async function POST(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const result = await runSelfReview((await params).id, { trigger: "manual" });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
