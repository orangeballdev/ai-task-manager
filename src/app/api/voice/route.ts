import { NextRequest, NextResponse } from "next/server";
import { getVoice, saveVoice } from "@/lib/voice-store";

// The built-in Voice skill (Skills → Voice). See src/lib/voice.ts.

/** GET /api/voice — the skill, its size against the ~1 page limit, version history and settings. */
export async function GET() {
  return NextResponse.json(await getVoice());
}

/** PUT /api/voice { content?, description?, note?, source?, autoInclude? } — saves a new version. */
export async function PUT(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await saveVoice(body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(r.value);
}
