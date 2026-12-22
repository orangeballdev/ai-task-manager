import { NextRequest, NextResponse } from "next/server";
import { findSkillFile, removeSkillFile, serveSkillFile } from "@/lib/skill-files-store";
import { findSkill } from "@/lib/skills-store";

type Ctx = { params: Promise<{ id: string; fileId: string }> };

/** GET /api/skills/[id]/files/[fileId][?inline=1] — an attached file's bytes (Range supported). */
export async function GET(req: NextRequest, { params }: Ctx) {
  const { id, fileId } = await params;
  const skill = await findSkill(decodeURIComponent(id));
  const file = skill && findSkillFile(skill, decodeURIComponent(fileId));
  const res = file && (await serveSkillFile(req, file.id, { inline: req.nextUrl.searchParams.get("inline") === "1" }));
  return res || NextResponse.json({ error: "File not found" }, { status: 404 });
}

/** DELETE /api/skills/[id]/files/[fileId] — manual skills only (403 for Git-sourced ones). */
export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const { id, fileId } = await params;
  const r = await removeSkillFile(decodeURIComponent(id), decodeURIComponent(fileId));
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ok: true, ...r.value });
}
