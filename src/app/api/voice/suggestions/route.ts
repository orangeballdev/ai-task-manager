import { NextRequest, NextResponse } from "next/server";
import { listVoiceSuggestions, proposeVoiceRule } from "@/lib/voice-store";
import { voiceModel } from "@/lib/voice-runtime";

/** GET /api/voice/suggestions[?status=pending|approved|dismissed|all] — proposed rules. */
export async function GET(req: NextRequest) {
  const status = req.nextUrl.searchParams.get("status") ?? "pending";
  if (!["pending", "approved", "dismissed", "all"].includes(status)) {
    return NextResponse.json({ error: "status must be pending, approved, dismissed or all." }, { status: 400 });
  }
  return NextResponse.json({ suggestions: await listVoiceSuggestions(status === "all" ? null : status) });
}

/**
 * POST /api/voice/suggestions { before, after, feedback?, taskId? } — learns from an edit: proposes
 * one rule, queued in the Inbox for approval (nothing is saved to the skill yet).
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await proposeVoiceRule(body, voiceModel());
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(r.value, { status: r.value.proposed ? 201 : 200 });
}
