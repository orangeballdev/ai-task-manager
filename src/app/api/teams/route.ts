import { NextRequest, NextResponse } from "next/server";
import { listTeams, createTeam } from "@/lib/teams";
import { isKnownWorkload } from "@/plugins/registry";

// GET /api/teams[?workload=video] — with `workload`, only teams for that workload plus
// untagged ones (what the new-task team picker offers).
export async function GET(req: NextRequest) {
  const workload = req.nextUrl.searchParams.get("workload");
  const teams = await listTeams();
  return NextResponse.json(workload ? teams.filter((t) => !t.workload || t.workload === workload) : teams);
}

export async function POST(req: NextRequest) {
  const body = await req.json() as { name?: string; isDefault?: boolean; workload?: string | null };
  if (body.workload && !isKnownWorkload(body.workload)) {
    return NextResponse.json({ error: `Unknown workload '${body.workload}'` }, { status: 400 });
  }
  const name = body.name?.trim();
  if (!name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }
  const team = await createTeam(name, Boolean(body.isDefault), undefined, body.workload || null);
  return NextResponse.json(team, { status: 201 });
}
