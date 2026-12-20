import { NextRequest, NextResponse } from "next/server";
import { apiError, authenticateApiRequest } from "@/lib/api-auth";
import { publicOrigin } from "@/lib/auth/oauth-providers";
import { createWebhook, listWebhooks, publicWebhook } from "@/lib/webhook-service";
import { readBody, respond } from "./_shared";

// Public API — webhooks. Same service (src/lib/webhook-service.ts) as the Webhooks page; the
// key's account owns what it creates and sees its own webhooks plus unowned ones.

// GET /api/v1/webhooks
export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const origin = publicOrigin(req.headers, req.url);
  const webhooks = await listWebhooks(auth.apiKey.createdByUserId);
  return NextResponse.json({ data: webhooks.map((w) => publicWebhook(w, origin)) });
}

// POST /api/v1/webhooks — { name, secretToken, mode?, assistantInstructions?, allowedActions?, … }
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readBody(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const origin = publicOrigin(req.headers, req.url);
  return respond(await createWebhook(body, auth.apiKey.createdByUserId), (w) => publicWebhook(w, origin), 201);
}
