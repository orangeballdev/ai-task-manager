import { NextRequest, NextResponse } from "next/server";
import { draftVoice, onboardingGuide } from "@/lib/voice-store";
import { voiceModel } from "@/lib/voice-runtime";

/** GET /api/voice/onboarding — the questions and how many writing samples to ask for. */
export async function GET() {
  return NextResponse.json(onboardingGuide());
}

/** POST /api/voice/onboarding { answers, samples, save? } — drafts the Voice skill (saved when save: true). */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await draftVoice(body, voiceModel());
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(r.value);
}
