import { NextRequest, NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { jsonError } from "@/lib/auth/http";
import { prisma } from "@/lib/db";
import { toPublicConnector } from "@/lib/connectors/registry";
import { findOwnedConnector } from "@/lib/connectors/store";
import { testConnector } from "@/lib/connectors/service-runtime";

export const runtime = "nodejs";

/** "Test connection": a cheap authenticated read (refreshing the token if needed); updates the status. */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ownerUserId = (await getCurrentSession())?.user.id ?? null;
  const row = await findOwnedConnector(id, ownerUserId);
  if (!row) return jsonError(404, "Connector not found.");
  const result = await testConnector(row);
  const updated = await prisma.connector.findUnique({ where: { id } });
  return NextResponse.json({ ...result, connector: updated ? toPublicConnector(updated) : null });
}
