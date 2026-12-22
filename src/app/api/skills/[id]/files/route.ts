import { NextRequest, NextResponse } from "next/server";
import { publicSkillFile } from "@/lib/skill-files";
import { addSkillFile } from "@/lib/skill-files-store";

/**
 * POST /api/skills/[id]/files { uploadId | text, path? } — attaches a finished chunked upload
 * (/api/uploads) or a text file to a manual skill, replacing the file at the same path.
 * GET /api/skills/[id] lists them (`files`).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await addSkillFile(decodeURIComponent(id), body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ...publicSkillFile(r.value.file), replaced: r.value.replaced }, { status: 201 });
}
