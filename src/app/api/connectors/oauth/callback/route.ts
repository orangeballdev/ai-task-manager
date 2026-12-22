import { NextRequest, NextResponse } from "next/server";
import { getCurrentSession } from "@/lib/auth/session";
import { requestOrigin } from "@/lib/request-origin";
import { completeConnectorSignIn } from "@/lib/connectors/service-runtime";
import { VAULT_HREF } from "@/lib/shell";

export const runtime = "nodejs";

/**
 * Where Google / Notion send the browser back after the user signs in. Swaps the code
 * for tokens (stored encrypted) and returns to the Vault page (/vault) with the outcome
 * in the query string. Session-protected like any page (the SameSite=Lax cookie rides
 * this top-level redirect); the single-use `state` ties the code to the connector and
 * to the account that started the sign-in.
 */
export async function GET(req: NextRequest) {
  const origin = requestOrigin(req);
  const back = new URL(VAULT_HREF, origin);
  const params = req.nextUrl.searchParams;
  const state = params.get("state");
  if (!state) {
    back.searchParams.set("oauth", "error");
    back.searchParams.set("message", "The sign-in response was missing its state.");
    return NextResponse.redirect(back);
  }
  try {
    const { type } = await completeConnectorSignIn({
      state,
      code: params.get("code"),
      error: params.get("error"),
      ownerUserId: (await getCurrentSession())?.user.id ?? null,
      origin,
    });
    back.searchParams.set("oauth", "connected");
    back.searchParams.set("type", type);
  } catch (err) {
    back.searchParams.set("oauth", "error");
    back.searchParams.set("message", err instanceof Error ? err.message : "Sign-in failed");
  }
  return NextResponse.redirect(back);
}
