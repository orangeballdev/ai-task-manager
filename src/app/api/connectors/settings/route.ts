import { NextRequest, NextResponse } from "next/server";
import { readJson, jsonError } from "@/lib/auth/http";
import { prisma } from "@/lib/db";
import { OAUTH_PROVIDERS } from "@/lib/connectors/oauth";
import { CONNECTOR_WORKLOAD_DEFAULTS_KEY, normalizeWorkloadDefaults } from "@/lib/connectors/registry";

export const runtime = "nodejs";

async function setSetting(key: string, value: string | null) {
  if (value === null || value === "") await prisma.setting.deleteMany({ where: { key } });
  else await prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

/**
 * Install-wide connector settings:
 *   { oauthApps?: { google?: { clientId?, clientSecret? }, notion?: {…} }, workloadDefaults?: { general: ["gmail"] } }
 * An omitted or empty clientSecret keeps the stored one; clientId "" clears both.
 * Env vars (CONNECTORS_<PROVIDER>_CLIENT_ID/SECRET) win over these.
 */
export async function PUT(req: NextRequest) {
  const body = await readJson(req);
  const apps = body.oauthApps;
  if (apps !== undefined) {
    if (!apps || typeof apps !== "object" || Array.isArray(apps)) return jsonError(400, "'oauthApps' must be an object.");
    for (const [id, raw] of Object.entries(apps as Record<string, unknown>)) {
      const provider = OAUTH_PROVIDERS[id as keyof typeof OAUTH_PROVIDERS];
      if (!provider) return jsonError(400, `Unknown OAuth provider '${id}'.`);
      if (!raw || typeof raw !== "object") return jsonError(400, `'oauthApps.${id}' must be an object.`);
      const { clientId, clientSecret } = raw as { clientId?: unknown; clientSecret?: unknown };
      if (clientId !== undefined) {
        if (typeof clientId !== "string") return jsonError(400, "'clientId' must be a string.");
        await setSetting(provider.settingClientId, clientId.trim());
        if (!clientId.trim()) await setSetting(provider.settingClientSecret, null);
      }
      if (typeof clientSecret === "string" && clientSecret.trim()) await setSetting(provider.settingClientSecret, clientSecret.trim());
    }
  }
  if (body.workloadDefaults !== undefined) {
    await setSetting(CONNECTOR_WORKLOAD_DEFAULTS_KEY, JSON.stringify(normalizeWorkloadDefaults(body.workloadDefaults)));
  }
  return NextResponse.json({ ok: true });
}
