import { NextRequest, NextResponse } from "next/server";
import { deleteSkill, findSkill, updateSkill } from "@/lib/skills-store";
import { publicSkill } from "@/lib/skills";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/skills/[id] — one skill (by id or name). */
export async function GET(_req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const skill = await findSkill(decodeURIComponent(id));
  if (!skill) return NextResponse.json({ error: "Skill not found" }, { status: 404 });
  return NextResponse.json(publicSkill(skill));
}

/** PATCH /api/skills/[id] { name?, description?, content? } — manual skills only (403 for Git-sourced ones). */
export async function PATCH(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await updateSkill(decodeURIComponent(id), body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(publicSkill(r.value));
}

/** DELETE /api/skills/[id] — manual skills only (403 for Git-sourced ones). */
export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const r = await deleteSkill(decodeURIComponent(id));
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ok: true, ...r.value });
}
