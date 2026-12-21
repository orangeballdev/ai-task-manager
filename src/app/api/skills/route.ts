import { NextRequest, NextResponse } from "next/server";
import { createSkill, listSkills } from "@/lib/skills-store";
import { parseSkillListFilter, publicSkill } from "@/lib/skills";
import { ensureVoiceSkill } from "@/lib/voice-store";

// Skills Library (/skills). See src/lib/skills.ts.

/** GET /api/skills[?q=search&source=manual|git] — every skill, name order (search hits on the name first). */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const filter = parseSkillListFilter(params.get("q") ?? undefined, params.get("source") ?? undefined);
  if (!filter.ok) return NextResponse.json({ error: filter.error }, { status: 400 });
  await ensureVoiceSkill(); // the built-in Voice skill is always listed
  const skills = await listSkills(filter.value);
  return NextResponse.json({ skills: skills.map(publicSkill) });
}

/** POST /api/skills { name, description?, content? } — a manual skill. 409 when the name is taken. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await createSkill(body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(publicSkill(r.value), { status: 201 });
}
