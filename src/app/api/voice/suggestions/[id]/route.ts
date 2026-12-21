import { NextRequest, NextResponse } from "next/server";
import { approveVoiceSuggestion, dismissVoiceSuggestion } from "@/lib/voice-store";

type Ctx = { params: Promise<{ id: string }> };

/** POST /api/voice/suggestions/[id] { action: "approve" | "dismiss", rule? } — `rule` rewords it before saving. */
export async function POST(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { action?: unknown; rule?: unknown } | null;
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  if (body.action === "approve") {
    const r = await approveVoiceSuggestion(id, typeof body.rule === "string" && body.rule.trim() ? body.rule : null);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json(r.value);
  }
  if (body.action === "dismiss") {
    const r = await dismissVoiceSuggestion(id);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json(r.value);
  }
  return NextResponse.json({ error: "action must be approve or dismiss." }, { status: 400 });
}
