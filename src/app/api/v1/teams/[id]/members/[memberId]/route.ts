import { NextRequest } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { removeMember, updateMember } from "@/lib/team-service";
import { BODY_NOT_OBJECT, readJsonObject, respondTeam } from "@/lib/api-v1-teams";

type Ctx = { params: Promise<{ id: string; memberId: string }> };

// PATCH — { name?, instructions?, requiresApproval? }; omitted fields are unchanged.
export async function PATCH(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, BODY_NOT_OBJECT, "invalid_request");
  const { id, memberId } = await params;
  return respondTeam(await updateMember(id, memberId, body));
}

export async function DELETE(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id, memberId } = await params;
  return respondTeam(await removeMember(id, memberId));
}
