import { NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { CONNECTOR_TYPES, toPublicConnector } from "@/lib/connectors/registry";
import { OAUTH_PROVIDERS, connectorCallbackUrl } from "@/lib/connectors/oauth";
import { getOAuthClient, listConnectorRows } from "@/lib/connectors/store";
import { getWorkloadConnectorDefaults } from "@/lib/connectors/defaults-runtime";
import { WORKLOAD_PLUGINS } from "@/plugins/registry";
import { requestOrigin } from "@/lib/request-origin";
import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

/**
 * The Connectors & Vault page (/vault): the connector types, the signed-in account's connected
 * accounts (never their credentials), the OAuth app status per provider and the
 * per-workload defaults. With sign-in off, connectors are shared by the install.
 */
export async function GET(req: NextRequest) {
  const ownerUserId = (await getCurrentSession())?.user.id ?? null;
  const rows = await listConnectorRows(ownerUserId);
  const origin = requestOrigin(req);
  const oauthApps = await Promise.all(
    Object.values(OAUTH_PROVIDERS).map(async (p) => {
      const client = await getOAuthClient(p.id);
      const stored = await prisma.setting.findUnique({ where: { key: p.settingClientId } });
      return {
        id: p.id,
        name: p.name,
        configured: Boolean(client),
        source: client?.source ?? null,
        // The client id isn't a secret; the secret is never returned.
        clientId: client?.clientId ?? stored?.value ?? "",
        envClientId: p.envClientId,
        envClientSecret: p.envClientSecret,
        consoleUrl: p.consoleUrl,
        redirectUri: connectorCallbackUrl(origin),
      };
    }),
  );
  return NextResponse.json({
    types: CONNECTOR_TYPES,
    connectors: rows.filter((r) => r.status !== "pending" || r.credentials).map(toPublicConnector),
    oauthApps,
    workloadDefaults: await getWorkloadConnectorDefaults(),
    workloads: WORKLOAD_PLUGINS.map((w) => ({ id: w.id, label: w.label })),
    signInRequired: ownerUserId !== null,
  });
}
