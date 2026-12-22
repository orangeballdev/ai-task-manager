import { redirect } from "next/navigation";
import { VAULT_HREF } from "@/lib/shell";

// The Vault (and the connectors) moved to its own top-level page. Old links keep working: the
// query string (e.g. ?oauth=connected from an OAuth sign-in) is carried over, and the browser
// keeps any #anchor (#vault, #oauth-apps) across the redirect.
export default async function ConnectorsSettingsRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) params.append(key, v);
  }
  const qs = params.toString();
  redirect(qs ? `${VAULT_HREF}?${qs}` : VAULT_HREF);
}
