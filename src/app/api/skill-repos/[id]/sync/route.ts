import { NextRequest, NextResponse } from "next/server";
import { syncSkillRepo } from "@/lib/skills-sync";

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/skill-repos/[id]/sync — "Sync now": pulls the repo and updates its skills before
 * answering. 404 unknown repo, 409 a sync is already running, 502 the sync failed (the error
 * is also stored on the repo).
 */
export async function POST(_req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const r = await syncSkillRepo(id);
  const status = r.status === "not_found" ? 404 : r.status === "busy" ? 409 : r.status === "error" ? 502 : 200;
  return NextResponse.json(r, { status });
}
