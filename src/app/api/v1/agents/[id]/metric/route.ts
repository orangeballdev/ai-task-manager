import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { setAgentMetric } from "@/lib/agents-store";
import { readJsonObject } from "../../../task-proposals/_body";

// POST /api/v1/agents/{id}/metric — body { value: number | null, note?: string }: record the
// success metric's current value. Same service as the MCP set_agent_metric tool.
// See src/lib/api-endpoints.ts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await setAgentMetric((await params).id, { value: body.value, note: body.note });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
