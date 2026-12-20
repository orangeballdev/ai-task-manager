import { NextRequest } from "next/server";
import { authenticateApiRequest } from "@/lib/api-auth";
import { listWebhookEvents, publicWebhookEvent } from "@/lib/webhook-service";
import { respond } from "../../_shared";

// GET /api/v1/webhooks/{id}/events[?limit=50] — newest first. Assistant-mode events carry the
// conversation id, the sanitised payload, the audit log and the tasks the run created.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const limit = Number(req.nextUrl.searchParams.get("limit") ?? 50) || 50;
  return respond(await listWebhookEvents(id, auth.apiKey.createdByUserId, limit), (events) => events.map(publicWebhookEvent));
}
