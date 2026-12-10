import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { createTeamWithMembers, listPublicTeams } from "@/lib/team-service";
import { BODY_NOT_OBJECT, readJsonObject, respondTeam } from "@/lib/api-v1-teams";
import { isKnownWorkload } from "@/plugins/registry";

// Public API — agent teams. Same service layer (src/lib/team-service.ts) as the MCP
// team tools; the writes are the src/lib/teams.ts functions the Teams page uses.

// GET /api/v1/teams[?workload=video] — with `workload`, only teams that can run it
// (tagged with it, or untagged).
export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const workload = req.nextUrl.searchParams.get("workload");
  if (workload && !isKnownWorkload(workload)) return apiError(400, `Unknown workload '${workload}'.`, "invalid_request");
  return NextResponse.json({ data: await listPublicTeams({ workload }) });
}

// POST /api/v1/teams — { name, workload?, isDefault?, members?: [{ name, instructions?, requiresApproval? }] }
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, BODY_NOT_OBJECT, "invalid_request");
  return respondTeam(await createTeamWithMembers(body), 201);
}
