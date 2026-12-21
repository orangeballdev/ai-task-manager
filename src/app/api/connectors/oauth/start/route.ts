import { CONNECTORS_ENABLED, CONNECTORS_OFF_MESSAGE } from "@/lib/connectors/registry";
import { NextRequest, NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { readJson, jsonError } from "@/lib/auth/http";
import { requestOrigin } from "@/lib/request-origin";
import { ConnectorServiceError, startConnectorSignIn } from "@/lib/connectors/service-runtime";

export const runtime = "nodejs";

/**
 * Starts connecting an account: { type, capabilities? } → { url } to send the browser
 * to. Reconnecting an existing connector (e.g. to grant a write scope) goes through
 * here too; `capabilities` omitted keeps the connector's current ones.
 */
export async function POST(req: NextRequest) {
  if (!CONNECTORS_ENABLED) return jsonError(410, CONNECTORS_OFF_MESSAGE);
  const body = await readJson(req);
  const ownerUserId = (await getCurrentSession())?.user.id ?? null;
  try {
    const { url } = await startConnectorSignIn({
      type: typeof body.type === "string" ? body.type : "",
      capabilities: body.capabilities,
      ownerUserId,
      origin: requestOrigin(req),
    });
    return NextResponse.json({ url });
  } catch (err) {
    if (err instanceof ConnectorServiceError) return jsonError(err.status, err.message);
    throw err;
  }
}
