import { NextRequest, NextResponse } from "next/server";
import { rollbackVoice } from "@/lib/voice-store";

/** POST /api/voice/rollback { version } — restores an earlier version (saved as a new one). */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { version?: unknown } | null;
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await rollbackVoice(body.version);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(r.value);
}
