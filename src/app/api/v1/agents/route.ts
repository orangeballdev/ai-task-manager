import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { createAgent, listAgents } from "@/lib/agents-store";
import { readJsonObject } from "../task-proposals/_body";

// Public API — Agents (long-lived, goal-driven owners of tasks). Same service layer as the Agents
// page and the MCP agent tools (src/lib/agents-store.ts). Documented in src/lib/api-endpoints.ts.
export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const result = await listAgents({ status: req.nextUrl.searchParams.get("status") ?? undefined });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await createAgent(body, auth.apiKey.createdByUserId);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value }, { status: 201 });
}
