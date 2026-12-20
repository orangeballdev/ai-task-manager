import { NextRequest } from "next/server";
import { apiError, authenticateApiRequest } from "@/lib/api-auth";
import { publicOrigin } from "@/lib/auth/oauth-providers";
import { deleteWebhook, findManageableWebhook, publicWebhook, updateWebhook } from "@/lib/webhook-service";
import { readBody, respond } from "../_shared";

type Ctx = { params: Promise<{ id: string }> };

// GET /api/v1/webhooks/{id}
export async function GET(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const webhook = await findManageableWebhook(id, auth.apiKey.createdByUserId);
  const origin = publicOrigin(req.headers, req.url);
  return respond(webhook ? { ok: true, value: webhook } : { ok: false, status: 404, message: "Webhook not found." }, (w) => publicWebhook(w, origin));
}

// PATCH /api/v1/webhooks/{id} — any create field; secretToken only when rotating it.
export async function PATCH(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const body = await readBody(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const origin = publicOrigin(req.headers, req.url);
  return respond(await updateWebhook(id, body, auth.apiKey.createdByUserId), (w) => publicWebhook(w, origin));
}

// DELETE /api/v1/webhooks/{id}
export async function DELETE(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  return respond(await deleteWebhook(id, auth.apiKey.createdByUserId), (v) => v);
}
