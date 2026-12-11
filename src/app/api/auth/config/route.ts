import { NextResponse } from "next/server";
import { signupsEnabled } from "@/lib/auth/http";
import { listPublicProviders } from "@/lib/auth/providers-store";

// Public: tells the sign-in and sign-up pages whether to offer "Create an account" and
// which providers (Google, GitHub, OpenID Connect) people can sign in with.
export const dynamic = "force-dynamic";

export async function GET() {
  const [signups, providers] = await Promise.all([signupsEnabled(), listPublicProviders()]);
  return NextResponse.json({ signupsEnabled: signups, providers });
}
