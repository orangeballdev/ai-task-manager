import { NextRequest, NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { readJson, jsonError } from "@/lib/auth/http";
import { prisma } from "@/lib/db";
import { requestOrigin } from "@/lib/request-origin";
import { toPublicConnector } from "@/lib/connectors/registry";
import { findOwnedConnector } from "@/lib/connectors/store";
import {
  ConnectorServiceError,
  disconnectConnector,
  setConnectorCapabilities,
  startConnectorSignIn,
} from "@/lib/connectors/service-runtime";

export const runtime = "nodejs";

async function owned(id: string) {
  const ownerUserId = (await getCurrentSession())?.user.id ?? null;
  return { ownerUserId, row: await findOwnedConnector(id, ownerUserId) };
}

/**
 * { name?, capabilities? }. Turning a write capability off applies at once (even to
 * running tasks). Turning one on that needs a permission the account hasn't granted
 * returns `reauthorizeUrl`: the browser goes through the provider's consent screen
 * again and the capability is switched on when it comes back.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ownerUserId, row } = await owned(id);
  if (!row) return jsonError(404, "Connector not found.");
  const body = await readJson(req);
  if (typeof body.name === "string") {
    const name = body.name.trim().slice(0, 80);
    if (!name) return jsonError(400, "The name can't be empty.");
    await prisma.connector.update({ where: { id }, data: { name } });
  }
  let reauthorizeUrl: string | undefined;
  if (body.capabilities !== undefined) {
    const result = await setConnectorCapabilities(row, body.capabilities);
    if (result.needsConsent.length > 0) {
      try {
        ({ url: reauthorizeUrl } = await startConnectorSignIn({
          type: row.type,
          capabilities: [...result.capabilities, ...result.needsConsent],
          ownerUserId,
          origin: requestOrigin(req),
        }));
      } catch (err) {
        if (err instanceof ConnectorServiceError) return jsonError(err.status, err.message);
        throw err;
      }
    }
  }
  const updated = await prisma.connector.findUnique({ where: { id } });
  return NextResponse.json({ connector: toPublicConnector(updated), ...(reauthorizeUrl && { reauthorizeUrl }) });
}

/** Disconnects: revokes the token at the provider (best effort) and deletes the stored credentials. */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { row } = await owned(id);
  if (!row) return jsonError(404, "Connector not found.");
  await disconnectConnector(row);
  return NextResponse.json({ ok: true });
}
