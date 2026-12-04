import { NextRequest, NextResponse } from "next/server";
import { deleteSkillRepo, updateSkillRepo } from "@/lib/skills-store";

type Ctx = { params: Promise<{ id: string }> };

/** PATCH /api/skill-repos/[id] { url?, branch?, subdirectory?, intervalMinutes?, enabled? } */
export async function PATCH(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await updateSkillRepo(id, body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(r.value);
}

/** DELETE /api/skill-repos/[id] — stops watching; the skills synced from it are removed. */
export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const r = await deleteSkillRepo(id);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ok: true, ...r.value });
}
