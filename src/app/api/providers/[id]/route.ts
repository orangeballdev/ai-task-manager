import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { parseCustomPricing } from "@/lib/custom-pricing";
import { parseTierModels } from "@/lib/model-tiers";
import { updateProviderSettings, type ProviderUpdateInput } from "@/lib/provider-service";

// Masks the API key and strips the raw PKI certificate/passphrase (binary + secret)
// from anything sent to the client — only a boolean "is one configured" is exposed.
function sanitizeProvider(provider: { apiKey: string | null; pkiCertData?: unknown; pkiCertPassphrase?: string | null; [key: string]: unknown }) {
  const rest = { ...provider };
  delete rest.pkiCertData;
  delete rest.pkiCertPassphrase;
  return {
    ...rest,
    apiKey: provider.apiKey ? "***" : null,
    pkiCertConfigured: !!provider.pkiCertData,
    customPricing: parseCustomPricing(typeof provider.customPricing === "string" ? provider.customPricing : null),
    tierModels: parseTierModels(typeof provider.tierModels === "string" ? provider.tierModels : null),
  };
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json() as ProviderUpdateInput;
  // Shared with the MCP / assistant update_provider tool (src/lib/provider-service.ts).
  const result = await updateProviderSettings(id, body);
  if (!result.ok) {
    return NextResponse.json({ error: result.status === 404 ? "Not found" : result.message }, { status: result.status });
  }
  return NextResponse.json(sanitizeProvider(result.value));
}

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const existing = await prisma.aIProvider.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

  if (existing.isDefault) {
    const total = await prisma.aIProvider.count();
    if (total === 1) {
      // Deleting the last provider — allow it
    } else {
      return NextResponse.json({ error: "Cannot delete the default provider, set another as default first" }, { status: 400 });
    }
  }

  // Nullify aiProviderId on tasks that used this provider
  await prisma.task.updateMany({ where: { aiProviderId: id }, data: { aiProviderId: null } });
  await prisma.aIProvider.delete({ where: { id } });

  return NextResponse.json({ ok: true });
}
