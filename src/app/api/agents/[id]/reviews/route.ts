import { NextRequest, NextResponse } from "next/server";
import { getSelfReview, runSelfReview } from "@/lib/agent-self-review-store";

type Params = { params: Promise<{ id: string }> };
const err = (r: { status: number; message: string; code: string }) => NextResponse.json({ error: r.message, code: r.code }, { status: r.status });

// GET /api/agents/{id}/reviews — the Self-review tab: review history, suggestions, instruction versions.
export async function GET(req: NextRequest, { params }: Params) {
  const result = await getSelfReview((await params).id, { limit: req.nextUrl.searchParams.get("limit") ?? undefined });
  return result.ok ? NextResponse.json(result.value) : err(result);
}

// POST /api/agents/{id}/reviews — "Review now" (skipped without a model call when there's no new feedback).
export async function POST(_req: NextRequest, { params }: Params) {
  const result = await runSelfReview((await params).id, { trigger: "manual" });
  return result.ok ? NextResponse.json(result.value) : err(result);
}
