import { NextRequest } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { addMember } from "@/lib/team-service";
import { BODY_NOT_OBJECT, readJsonObject, respondTeam } from "@/lib/api-v1-teams";

// POST /api/v1/teams/{id}/members — { name, instructions?, requiresApproval? }; appended as the last stage.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, BODY_NOT_OBJECT, "invalid_request");
  const { id } = await params;
  return respondTeam(await addMember(id, body), 201);
}
