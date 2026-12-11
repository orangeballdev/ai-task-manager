import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireSession } from "@/lib/auth/session";
import { jsonError, readJson } from "@/lib/auth/http";
import { validateProviderInput } from "@/lib/auth/oauth-providers";
import { checkProviderReachable } from "@/lib/auth/oauth-runtime";
import { listProvidersForAdmin } from "@/lib/auth/providers-store";

// Settings → Security → Sign-in providers: Google, GitHub and OpenID Connect providers
// people can sign in with. Signed-in users only; client secrets are never returned.
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  return NextResponse.json(await listProvidersForAdmin());
}

export async function POST(req: NextRequest) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  const v = validateProviderInput(await readJson(req));
  if (!v.ok) return jsonError(400, v.error);
  const { clientSecret, ...data } = v.data;
  const created = await prisma.authProvider.create({ data: { ...data, clientSecret: clientSecret ?? "" } });
  console.log(`[auth] sign-in provider "${created.name}" (${created.type}) added by ${auth.session.user.email}`);
  // Saved either way; a warning tells the admin the issuer can't be reached from here.
  const warning = created.type !== "github" ? await checkProviderReachable(created) : null;
  return NextResponse.json({ id: created.id, warning }, { status: 201 });
}
