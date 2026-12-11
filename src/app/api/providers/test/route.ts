import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isTestableProviderType } from "@/lib/provider-connection-test";
import { testProviderConnection } from "@/lib/provider-connection-test-runtime";

// "Test connection" in the provider form (Settings → AI). Takes the form's *unsaved* values,
// so it works while adding a provider too. When editing, `providerId` lets an unchanged
// (masked) API key fall back to the stored one; the key itself is never sent back.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null) as {
    type?: string;
    baseUrl?: string | null;
    apiKey?: string | null;
    model?: string | null;
    providerId?: string | null;
  } | null;
  if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  if (!isTestableProviderType(body.type)) {
    return NextResponse.json({ error: "Connection tests are available for Anthropic API and OpenAI-compatible providers" }, { status: 400 });
  }

  let apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  if ((!apiKey || apiKey === "***") && body.providerId) {
    const stored = await prisma.aIProvider.findUnique({ where: { id: body.providerId }, select: { apiKey: true } });
    apiKey = stored?.apiKey ?? "";
  }
  if (apiKey === "***") apiKey = "";

  const result = await testProviderConnection({
    type: body.type,
    baseUrl: body.baseUrl,
    apiKey: apiKey || null,
    model: body.model,
  });
  return NextResponse.json(result);
}
