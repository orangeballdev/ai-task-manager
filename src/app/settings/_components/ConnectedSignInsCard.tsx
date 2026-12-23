"use client";
// Settings → Account → Connected sign-ins: Google / GitHub / OpenID Connect accounts
// linked to this account. Connecting goes through the provider (start?mode=link).
import { useEffect } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { confirm } from "@/components/ui/confirm-dialog";
import { ProviderIcon } from "@/components/auth/ProviderButtons";
import type { PublicProvider } from "@/lib/auth/providers-store";

// Same as providerBrand() in oauth-providers.ts, which imports Node's crypto.
const brandOf = (type: string) => (type === "google" || type === "github" ? type : null);

export interface IdentityRow {
  id: string;
  email: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  providerId: string;
  providerName: string;
  providerType: string;
}

function fmt(d: string | null) {
  return d ? new Date(d).toLocaleString() : "never";
}

export function ConnectedSignInsCard({
  identities,
  providers,
  onChange,
}: {
  identities: IdentityRow[];
  providers: PublicProvider[];
  onChange: () => void;
}) {
  // The provider round trip lands back here with ?linked=<name> or ?error=<message>.
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const linked = sp.get("linked");
    const error = sp.get("error");
    if (linked) toast.success(`${linked} account connected`);
    if (error) toast.error(error);
    if (linked || error) {
      sp.delete("linked");
      sp.delete("error");
      const qs = sp.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`);
    }
  }, []);

  if (identities.length === 0 && providers.length === 0) return null;

  async function disconnect(i: IdentityRow) {
    const ok = await confirm({
      title: `Disconnect ${i.providerName}?`,
      description: `You won't be able to sign in with ${i.providerName}${i.email ? ` (${i.email})` : ""} any more.`,
      confirmLabel: "Disconnect",
      variant: "destructive",
    });
    if (!ok) return;
    const res = await fetch(`/api/auth/identities/${i.id}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(data.error ?? "Failed to disconnect");
      return;
    }
    toast.success(`${i.providerName} disconnected`);
    onChange();
  }

  const linked = new Set(identities.map((i) => i.providerId));
  const connectable = providers.filter((p) => !linked.has(p.id));

  return (
    <Card>
      <CardHeader>
        <CardTitle id="connected-sign-ins" className="text-base scroll-mt-24">Connected sign-ins</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">
          Sign in with these accounts instead of a password or passkey.
        </p>
        {identities.length > 0 && (
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
            {identities.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="flex items-center gap-2 min-w-0">
                  <ProviderIcon brand={brandOf(i.providerType)} />
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{i.providerName}{i.email ? ` · ${i.email}` : ""}</p>
                    <p className="text-xs text-muted-foreground">Connected {fmt(i.createdAt)} · last used {fmt(i.lastUsedAt)}</p>
                  </div>
                </div>
                <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => disconnect(i)}>
                  Disconnect
                </Button>
              </li>
            ))}
          </ul>
        )}
        {connectable.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {connectable.map((p) => (
              <a
                key={p.id}
                href={`${p.startUrl}?mode=link`}
                className="inline-flex h-8 touch:h-10 items-center gap-2 rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-accent hover:text-accent-foreground"
              >
                <ProviderIcon brand={p.brand} />
                Connect {p.name}
              </a>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
