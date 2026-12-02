import { NextRequest, NextResponse } from "next/server";
import { createSkillRepo, listSkillRepos } from "@/lib/skills-store";

// Git repositories watched by the Skills Library. Credentials are never part of a repo:
// the sync uses Settings → Git. See src/lib/skills-sync.ts.

/** GET /api/skill-repos — watched repos with their last sync time/status/error and skill count. */
export async function GET() {
  return NextResponse.json({ repos: await listSkillRepos() });
}

/**
 * POST /api/skill-repos { url, branch?, subdirectory?, intervalMinutes?, enabled? } — starts
 * watching a repo. The worker syncs it on its next poll; POST …/[id]/sync syncs right away.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await createSkillRepo(body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(r.value, { status: 201 });
}
