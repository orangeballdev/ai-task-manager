"use client";
// Settings → Security → Sign-in providers: Google, GitHub and OpenID Connect providers
// (Okta, Microsoft Entra ID, Keycloak, Auth0, …) people can sign in with — the same set
// ObiStack offers. API: /api/auth/sign-in-providers.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Copy, Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { confirm } from "@/components/ui/confirm-dialog";
import { copyToClipboard } from "@/lib/clipboard";
import { ProviderIcon } from "@/components/auth/ProviderButtons";

type ProviderType = "google" | "github" | "oidc";

interface ProviderRow {
  id: string;
  type: ProviderType;
  name: string;
  clientId: string;
  hasSecret: boolean;
  issuer: string | null;
  scopes: string | null;
  allowSignUp: boolean;
  allowedDomains: string | null;
  emailClaim: string | null;
  nameClaim: string | null;
  requireVerifiedEmail: boolean;
  isEnabled: boolean;
  identityCount: number;
}

interface FormState {
  type: ProviderType;
  name: string;
  clientId: string;
  clientSecret: string;
  issuer: string;
  scopes: string;
  allowSignUp: boolean;
  allowedDomains: string;
  emailClaim: string;
  nameClaim: string;
  requireVerifiedEmail: boolean;
}

const TYPE_LABELS: Record<ProviderType, string> = { google: "Google", github: "GitHub", oidc: "OpenID Connect" };

const SETUP: Record<ProviderType, string> = {
  google: "Google Cloud console → APIs & Services → Credentials → Create OAuth client ID (Web application). Add the redirect URI below as an authorised redirect URI.",
  github: "GitHub → Settings → Developer settings → OAuth Apps → New OAuth App (or an organisation's). Set the authorisation callback URL to the redirect URI below.",
  oidc: "Create a web application (authorization code flow with PKCE) in Okta, Microsoft Entra ID, Keycloak, Auth0, Authentik, … and add the redirect URI below. The issuer is the address its /.well-known/openid-configuration lives under.",
};

const emptyForm = (type: ProviderType = "google"): FormState => ({
  type,
  name: TYPE_LABELS[type],
  clientId: "",
  clientSecret: "",
  issuer: "",
  scopes: "",
  allowSignUp: false,
  allowedDomains: "",
  emailClaim: "",
  nameClaim: "",
  requireVerifiedEmail: true,
});

async function api(url: string, method = "GET", body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

const subscribeToNothing = () => () => {};

function RedirectUri({ providerId }: { providerId: string | null }) {
  const origin = useSyncExternalStore(subscribeToNothing, () => window.location.origin, () => "");
  if (!providerId) {
    return <p className="text-xs text-muted-foreground">Save the provider to get the redirect URI to register with it.</p>;
  }
  const uri = `${origin}/api/auth/providers/${providerId}/callback`;
  return (
    <div className="flex items-center gap-2 min-w-0">
      <code className="text-xs bg-muted px-2 py-1 rounded truncate flex-1">{uri}</code>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-7 shrink-0"
        aria-label="Copy redirect URI"
        onClick={() => copyToClipboard(uri).then(() => toast.success("Redirect URI copied"), () => toast.error("Failed to copy to clipboard"))}
      >
        <Copy className="size-3.5" />
      </Button>
    </div>
  );
}

export function SignInProvidersCard() {
  const [providers, setProviders] = useState<ProviderRow[] | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm());
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setProviders(await api("/api/auth/sign-in-providers"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load sign-in providers");
    }
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- async loader; setState happens after an await
  useEffect(() => { void load(); }, [load]);

  function startNew() {
    setForm(emptyForm());
    setEditing("new");
  }

  function startEdit(p: ProviderRow) {
    setForm({
      type: p.type,
      name: p.name,
      clientId: p.clientId,
      clientSecret: "",
      issuer: p.type === "google" ? "" : p.issuer ?? "",
      scopes: p.scopes ?? "",
      allowSignUp: p.allowSignUp,
      allowedDomains: p.allowedDomains ?? "",
      emailClaim: p.emailClaim ?? "",
      nameClaim: p.nameClaim ?? "",
      requireVerifiedEmail: p.requireVerifiedEmail,
    });
    setEditing(p.id);
  }

  function setType(type: ProviderType) {
    setForm((f) => ({ ...f, type, name: !f.name || Object.values(TYPE_LABELS).includes(f.name) ? TYPE_LABELS[type] : f.name }));
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const body = { ...form, issuer: form.issuer || null };
      const isNew = editing === "new";
      const r = await api(isNew ? "/api/auth/sign-in-providers" : `/api/auth/sign-in-providers/${editing}`, isNew ? "POST" : "PATCH", body);
      if (r.warning) toast.warning(`Saved, but the provider couldn't be reached: ${r.warning}`);
      else toast.success(isNew ? "Provider added. Register the redirect URI with it." : "Provider updated");
      // Stay on a new provider so its redirect URI can be copied.
      setEditing(isNew ? r.id : null);
      if (isNew) setForm((f) => ({ ...f, clientSecret: "" }));
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  }

  async function toggle(p: ProviderRow) {
    try {
      await api(`/api/auth/sign-in-providers/${p.id}`, "PATCH", { isEnabled: !p.isEnabled });
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update");
    }
  }

  async function remove(p: ProviderRow) {
    const ok = await confirm({
      title: `Remove ${p.name}?`,
      description:
        p.identityCount > 0
          ? `${p.identityCount} account${p.identityCount === 1 ? " is" : "s are"} connected to it. Anyone who only signs in with ${p.name} will need a password or passkey (scripts/reset-password.ts can set one).`
          : `Nobody can sign in with ${p.name} any more.`,
      confirmLabel: "Remove",
      variant: "destructive",
    });
    if (!ok) return;
    try {
      await api(`/api/auth/sign-in-providers/${p.id}`, "DELETE");
      if (editing === p.id) setEditing(null);
      toast.success("Provider removed");
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to remove");
    }
  }

  const editingRow = providers?.find((p) => p.id === editing) ?? null;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="sign-in-providers" className="text-base scroll-mt-24">Sign-in providers</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Let people sign in with Google, GitHub or any OpenID Connect provider (Okta, Microsoft Entra ID, Keycloak, Auth0, …).
          A provider signs in the account with the email address it has verified, and connects it. With sign-up on, a first
          sign-in from an unknown address creates an account; restrict that to your own domains with Allowed domains.
        </p>

        {providers === null ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : providers.length > 0 && (
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
            {providers.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="flex items-center gap-2 min-w-0">
                  <ProviderIcon brand={p.type === "oidc" ? null : p.type} />
                  <div className="min-w-0">
                    <p className="text-sm font-medium flex items-center gap-2 flex-wrap">
                      {p.name}
                      <Badge variant="outline" className="text-xs">{TYPE_LABELS[p.type] ?? p.type}</Badge>
                      {p.allowSignUp && <Badge variant="secondary" className="text-xs">sign-up</Badge>}
                    </p>
                    <p className="text-xs text-muted-foreground truncate">
                      {p.identityCount} connected account{p.identityCount === 1 ? "" : "s"}
                      {p.allowedDomains ? ` · ${p.allowedDomains}` : ""}
                      {p.type !== "google" && p.issuer ? ` · ${p.issuer}` : ""}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Switch checked={p.isEnabled} onCheckedChange={() => toggle(p)} aria-label={p.isEnabled ? "Disable" : "Enable"} />
                  <Button variant="ghost" size="icon" className="size-8" onClick={() => startEdit(p)} aria-label="Edit">
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button variant="ghost" size="icon" className="size-8 text-destructive hover:text-destructive" onClick={() => remove(p)} aria-label="Remove">
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {editing === null ? (
          <div>
            <Button size="sm" onClick={startNew}>Add a provider</Button>
          </div>
        ) : (
          <form onSubmit={save} className="flex flex-col gap-3 rounded-md border border-border p-3 max-w-2xl">
            <div className="flex flex-col gap-1.5">
              <Label>Type</Label>
              <div className="flex flex-wrap gap-2">
                {(["google", "github", "oidc"] as ProviderType[]).map((t) => (
                  <Button
                    key={t}
                    type="button"
                    size="sm"
                    variant={form.type === t ? "default" : "outline"}
                    onClick={() => setType(t)}
                    disabled={editing !== "new" && editingRow?.type !== t}
                  >
                    {TYPE_LABELS[t]}
                  </Button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{SETUP[form.type]}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Redirect URI</Label>
              <RedirectUri providerId={editing === "new" ? null : editing} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sp-name">Button label</Label>
                <Input id="sp-name" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="Okta" />
              </div>
              {form.type !== "google" && (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="sp-issuer">
                    {form.type === "github" ? <>GitHub Enterprise URL <span className="text-muted-foreground font-normal">(optional)</span></> : "Issuer URL"}
                  </Label>
                  <Input
                    id="sp-issuer"
                    value={form.issuer}
                    onChange={(e) => setForm((f) => ({ ...f, issuer: e.target.value }))}
                    placeholder={form.type === "github" ? "Blank = github.com" : "https://login.example.com/oauth2/default"}
                    required={form.type === "oidc"}
                  />
                </div>
              )}
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sp-client-id">Client ID</Label>
                <Input id="sp-client-id" value={form.clientId} onChange={(e) => setForm((f) => ({ ...f, clientId: e.target.value }))} required autoComplete="off" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sp-client-secret">
                  Client secret{" "}
                  {editing !== "new" && editingRow?.hasSecret ? (
                    <span className="text-muted-foreground font-normal">(blank = keep)</span>
                  ) : form.type === "oidc" ? (
                    <span className="text-muted-foreground font-normal">(blank = public client, PKCE alone)</span>
                  ) : null}
                </Label>
                <Input
                  id="sp-client-secret"
                  type="password"
                  value={form.clientSecret}
                  onChange={(e) => setForm((f) => ({ ...f, clientSecret: e.target.value }))}
                  required={form.type !== "oidc" && (editing === "new" || !editingRow?.hasSecret)}
                  autoComplete="new-password"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sp-domains">Allowed domains <span className="text-muted-foreground font-normal">(optional)</span></Label>
                <Input id="sp-domains" value={form.allowedDomains} onChange={(e) => setForm((f) => ({ ...f, allowedDomains: e.target.value }))} placeholder="example.com, example.org" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sp-scopes">Scopes <span className="text-muted-foreground font-normal">(optional)</span></Label>
                <Input
                  id="sp-scopes"
                  value={form.scopes}
                  onChange={(e) => setForm((f) => ({ ...f, scopes: e.target.value }))}
                  placeholder={form.type === "github" ? "read:user user:email" : "openid email profile"}
                />
              </div>
              {form.type === "oidc" && (
                <>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="sp-email-claim">Email claim <span className="text-muted-foreground font-normal">(optional)</span></Label>
                    <Input
                      id="sp-email-claim"
                      value={form.emailClaim}
                      onChange={(e) => setForm((f) => ({ ...f, emailClaim: e.target.value }))}
                      placeholder="email"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <p className="text-xs text-muted-foreground">The claim holding the email address. A dotted path such as user.email reads a nested value.</p>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="sp-name-claim">Name claim <span className="text-muted-foreground font-normal">(optional)</span></Label>
                    <Input
                      id="sp-name-claim"
                      value={form.nameClaim}
                      onChange={(e) => setForm((f) => ({ ...f, nameClaim: e.target.value }))}
                      placeholder="name"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <p className="text-xs text-muted-foreground">The claim holding the person&apos;s name, used when a first sign-in creates their account.</p>
                  </div>
                </>
              )}
            </div>
            {form.type === "oidc" && (
              <div className="flex items-start gap-3">
                <Switch
                  id="sp-verified"
                  checked={form.requireVerifiedEmail}
                  onCheckedChange={(v) => setForm((f) => ({ ...f, requireVerifiedEmail: v }))}
                />
                <div className="flex flex-col gap-0.5">
                  <Label htmlFor="sp-verified">Require the provider to say the email address is verified</Label>
                  <p className="text-xs text-muted-foreground">
                    Turn this off only for a provider that never sends email_verified, such as some Microsoft Entra ID setups, and whose addresses you trust.
                  </p>
                </div>
              </div>
            )}
            <div className="flex items-start gap-3">
              <Switch id="sp-signup" checked={form.allowSignUp} onCheckedChange={(v) => setForm((f) => ({ ...f, allowSignUp: v }))} />
              <div className="flex flex-col gap-0.5">
                <Label htmlFor="sp-signup">Create accounts on first sign-in</Label>
                <p className="text-xs text-muted-foreground">
                  Off: only people who already have an account (with the same verified email) can sign in this way.
                  Every account can see and change everything here, so use Allowed domains when this is on.
                </p>
              </div>
            </div>
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={saving}>{saving ? "Saving…" : editing === "new" ? "Add provider" : "Save"}</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>{editing === "new" ? "Cancel" : "Close"}</Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
