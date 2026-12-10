import { NextRequest } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { deleteTeamChecked, getPublicTeam, updateTeamSettings } from "@/lib/team-service";
import { BODY_NOT_OBJECT, readJsonObject, respondTeam } from "@/lib/api-v1-teams";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  return respondTeam(await getPublicTeam(id));
}

// PATCH — { name?, workload? (null/"" = any), isDefault? }; omitted fields are unchanged.
export async function PATCH(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, BODY_NOT_OBJECT, "invalid_request");
  const { id } = await params;
  return respondTeam(await updateTeamSettings(id, body));
}

// DELETE[?force=true] — 409 team_in_use while unfinished tasks use the team, unless forced.
export async function DELETE(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const force = req.nextUrl.searchParams.get("force") === "true";
  return respondTeam(await deleteTeamChecked(id, { force }));
}
