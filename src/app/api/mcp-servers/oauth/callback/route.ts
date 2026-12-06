import { NextRequest, NextResponse } from "next/server";
import { completeOAuthSignIn } from "@/lib/mcp-server-oauth-runtime";
import { requestOrigin } from "@/lib/request-origin";

export const runtime = "nodejs";

/**
 * Where an external MCP server's authorization server sends the browser back
 * after the user signs in. Swaps the code for tokens and returns to
 * Settings → MCP Servers with the outcome in the query string. Needs the user's
 * session like any other page (the cookie is SameSite=Lax, so it's sent on this
 * top-level redirect); the single-use `state` ties the code to the server.
 */
export async function GET(req: NextRequest) {
  const back = new URL("/settings/mcp-servers", requestOrigin(req));
  const params = req.nextUrl.searchParams;
  const state = params.get("state");
  const code = params.get("code");
  const error = params.get("error");
  if (error || !state || !code) {
    back.searchParams.set("oauth", "error");
    back.searchParams.set(
      "message",
      error ? `${params.get("error_description") || error}` : "The sign-in response was missing its code or state.",
    );
    return NextResponse.redirect(back);
  }
  try {
    const { name } = await completeOAuthSignIn(state, code);
    back.searchParams.set("oauth", "connected");
    back.searchParams.set("server", name);
  } catch (err) {
    back.searchParams.set("oauth", "error");
    back.searchParams.set("message", err instanceof Error ? err.message : "Sign-in failed");
  }
  return NextResponse.redirect(back);
}
