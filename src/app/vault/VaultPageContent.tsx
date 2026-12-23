"use client";

/**
 * The Vault page (/vault; "Connectors & Vault" while connectors are on): connect Google
 * Calendar, Gmail, Google Drive and Notion accounts, opt in to write access per connector, test and disconnect them, set the
 * per-workload defaults and configure the OAuth apps. While CONNECTORS_ENABLED is false the
 * page is just the Vault, plus Disconnect for accounts connected earlier. See src/lib/connectors/.
 */
import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CardGrid } from "@/components/ui/card-grid";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm-dialog";
import { CheckCircle2, Copy, ExternalLink, Loader2, LogIn, PlugZap, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { CONNECTORS_ENABLED, type ConnectorTypeDef, type PublicConnector } from "@/lib/connectors/registry";
import { VaultSection } from "./VaultSection";

interface OAuthAppInfo {
  id: "google" | "notion";
  name: string;
  configured: boolean;
  source: "env" | "settings" | null;
  clientId: string;
  envClientId: string;
  envClientSecret: string;
  consoleUrl: string;
  redirectUri: string;
}

interface ConnectorsResponse {
  types: ConnectorTypeDef[];
  connectors: PublicConnector[];
  oauthApps: OAuthAppInfo[];
  workloadDefaults: Record<string, string[]>;
  workloads: { id: string; label: string }[];
  signInRequired: boolean;
}

const APP_HINTS: Record<string, string> = {
  google:
    "In a Google Cloud project, enable the Google Calendar, Gmail and Google Drive APIs, configure the OAuth consent screen, and create an OAuth client of type \"Web application\" with the redirect URI below.",
  notion:
    "Create a public integration in Notion, add the redirect URI below, and give it \"Read content\" (plus \"Insert\" and \"Update content\" if you want write access).",
};

function when(d: string | Date | null | undefined): string {
  return d ? new Date(d).toLocaleString() : "never";
}

function StatusBadge({ c }: { c: PublicConnector }) {
  if (c.status === "connected") return <Badge className="bg-emerald-600/15 text-emerald-700 dark:text-emerald-400 border-emerald-600/30">Connected</Badge>;
  if (c.status === "expired") return <Badge className="bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30">Expired — reconnect</Badge>;
  if (c.status === "error") return <Badge className="bg-red-500/15 text-red-700 dark:text-red-400 border-red-500/30">Error</Badge>;
  return <Badge variant="outline">Pending</Badge>;
}

export default function VaultPageContent() {
  const [data, setData] = useState<ConnectorsResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [defaults, setDefaults] = useState<Record<string, string[]>>({});
  const [apps, setApps] = useState<Record<string, { clientId: string; clientSecret: string }>>({});

  const load = useCallback(async () => {
    const res = await fetch("/api/connectors");
    if (!res.ok) {
      toast.error("Couldn't load connectors");
      return;
    }
    const d = (await res.json()) as ConnectorsResponse;
    setData(d);
    setDefaults(d.workloadDefaults);
    setApps(Object.fromEntries(d.oauthApps.map((a) => [a.id, { clientId: a.clientId, clientSecret: "" }])));
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
    void load();
    const params = new URLSearchParams(window.location.search);
    const oauth = params.get("oauth");
    if (oauth === "connected") toast.success("Account connected");
    else if (oauth === "error") toast.error(params.get("message") || "Sign-in failed");
    if (oauth) window.history.replaceState(null, "", window.location.pathname);
  }, [load]);

  async function connect(type: string, capabilities?: string[]) {
    setBusy(type);
    try {
      const res = await fetch("/api/connectors/oauth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, ...(capabilities && { capabilities }) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.url) throw new Error(body.error || "Couldn't start the sign-in");
      window.location.assign(body.url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't start the sign-in");
      setBusy(null);
    }
  }

  async function test(c: PublicConnector) {
    setBusy(c.id);
    try {
      const res = await fetch(`/api/connectors/${c.id}/test`, { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (body.ok) toast.success(body.message);
      else toast.error(body.message || body.error || "Test failed");
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function disconnect(c: PublicConnector, type: ConnectorTypeDef) {
    const ok = await confirm({
      title: `Disconnect ${type.name}?`,
      description: "The stored tokens are deleted (and revoked at the provider where possible). Tasks that select this connector run without it until you connect it again.",
      confirmLabel: "Disconnect",
      variant: "destructive",
    });
    if (!ok) return;
    const res = await fetch(`/api/connectors/${c.id}`, { method: "DELETE" });
    if (res.ok) toast.success(`${type.name} disconnected`);
    else toast.error("Failed to disconnect");
    await load();
  }

  async function setCapability(c: PublicConnector, type: ConnectorTypeDef, capId: string, on: boolean) {
    const cap = type.capabilities.find((x) => x.id === capId)!;
    if (on) {
      const ok = await confirm({
        title: `Allow agents to ${cap.label.toLowerCase()}?`,
        description:
          capId === "send"
            ? "Agents will be able to send email from your real account without review. Only tasks that select Gmail can use it, and the agent is told to send only when the task explicitly says so — but sent mail can't be recalled. Prefer drafts unless a task really must send."
            : `Agents running tasks that select ${type.name} will be able to act on your real account: ${cap.description} Every call is recorded in the task log.`,
        confirmLabel: "Allow",
        variant: capId === "send" ? "destructive" : undefined,
      });
      if (!ok) return;
    }
    const next = on ? [...new Set([...c.capabilities, ...c.capabilitiesNeedingConsent, capId])] : c.capabilities.filter((x) => x !== capId);
    setBusy(c.id);
    try {
      const res = await fetch(`/api/connectors/${c.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capabilities: next }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Failed");
      if (body.reauthorizeUrl) {
        toast.info(`${type.name} needs to grant the extra permission — redirecting to the sign-in`);
        window.location.assign(body.reauthorizeUrl);
        return;
      }
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setBusy(null);
    }
  }

  async function saveDefaults() {
    const res = await fetch("/api/connectors/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workloadDefaults: defaults }),
    });
    if (res.ok) toast.success("Defaults saved");
    else toast.error("Failed to save");
    await load();
  }

  async function saveApp(id: string) {
    const v = apps[id];
    const res = await fetch("/api/connectors/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ oauthApps: { [id]: { clientId: v.clientId, ...(v.clientSecret && { clientSecret: v.clientSecret }) } } }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) toast.success("OAuth app saved");
    else toast.error(body.error || "Failed to save");
    await load();
  }

  if (!data) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Loading…
      </div>
    );
  }

  if (!CONNECTORS_ENABLED) {
    const leftover = data.connectors.filter((c) => c.hasCredentials);
    return (
      <div className="flex flex-col gap-4">
        {leftover.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle id="connected-accounts">Previously connected accounts</CardTitle>
              <p className="text-sm text-muted-foreground">
                Connectors are switched off, so agents can&apos;t use these accounts. Disconnect to delete the stored sign-in.
              </p>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {leftover.map((c) => {
                const type = data.types.find((t) => t.id === c.type);
                return type && (
                  <div key={c.id} className="flex flex-wrap items-center justify-between gap-3">
                    <span className="text-sm">{type.name}{c.accountLabel ? ` · ${c.accountLabel}` : ""}</span>
                    <Button size="sm" variant="destructive" onClick={() => disconnect(c, type)}>
                      <Trash2 className="size-3.5" /> Disconnect
                    </Button>
                  </div>
                );
              })}
            </CardContent>
          </Card>
        )}
        <VaultSection />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="pt-6 flex flex-col gap-2 text-sm text-muted-foreground">
          <p>
            Connect your accounts so agents can use them as tools — research digests, competitor monitoring, weekly
            reports. A connector is only used by tasks that select it (Advanced options → <strong>Connectors</strong>),
            and it&apos;s <strong>read-only</strong> unless you switch write access on below.
          </p>
          <p>
            Every call an agent makes is recorded in the task&apos;s log (write actions are highlighted). Tokens are
            stored encrypted and never given to the agent: the worker makes the calls on its behalf.
            {data.signInRequired ? " Connectors belong to your account; other users connect their own." : ""}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="connected-accounts" className="flex items-center gap-2">
            <PlugZap className="size-4" /> Connected accounts
          </CardTitle>
        </CardHeader>
        <CardContent>
          <CardGrid align="start">
          {data.types.map((type) => {
            const c = data.connectors.find((x) => x.type === type.id);
            const app = data.oauthApps.find((a) => a.id === type.oauthProvider);
            return (
              <div key={type.id} className="rounded-lg border border-border p-4 flex flex-col gap-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 font-medium">
                      {type.name} {c && <StatusBadge c={c} />}
                    </div>
                    <p className="text-xs text-muted-foreground">{type.description} {type.readAccess}</p>
                    {c?.accountLabel && <p className="text-xs mt-1">Signed in as <strong>{c.accountLabel}</strong></p>}
                    {c?.statusMessage && (
                      <p className="mt-1 flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
                        <TriangleAlert className="size-3 shrink-0" /> {c.statusMessage}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {!c ? (
                      <Button size="sm" onClick={() => connect(type.id)} disabled={!app?.configured || busy === type.id}>
                        {busy === type.id ? <Loader2 className="size-3.5 animate-spin" /> : <LogIn className="size-3.5" />} Connect
                      </Button>
                    ) : (
                      <>
                        <Button size="sm" variant="outline" onClick={() => test(c)} disabled={busy === c.id}>
                          {busy === c.id ? <Loader2 className="size-3.5 animate-spin" /> : <CheckCircle2 className="size-3.5" />} Test connection
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => connect(type.id)} disabled={!app?.configured || busy === type.id}>
                          <RefreshCw className="size-3.5" /> Reconnect
                        </Button>
                        <Button size="sm" variant="destructive" onClick={() => disconnect(c, type)}>
                          <Trash2 className="size-3.5" /> Disconnect
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                {!app?.configured && (
                  <p className="text-xs text-muted-foreground">
                    Set up the {app?.name} OAuth app first (<a href="#oauth-apps" className="underline">OAuth apps</a> below).
                  </p>
                )}
                {c && (
                  <>
                    {type.capabilities.length > 0 && (
                      <div className="flex flex-col gap-2 border-t border-border pt-3">
                        <div className="text-xs font-medium">Write access <span className="font-normal text-muted-foreground">(off = read-only)</span></div>
                        {type.capabilities.map((cap) => {
                          const on = c.capabilities.includes(cap.id);
                          const pending = c.capabilitiesNeedingConsent.includes(cap.id);
                          return (
                            <div key={cap.id} className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <div className="text-sm">{cap.label}</div>
                                <div className="text-xs text-muted-foreground">{cap.description}</div>
                                {pending && <div className="text-xs text-amber-600 dark:text-amber-400">Enabled, but the permission wasn&apos;t granted yet — reconnect to grant it.</div>}
                              </div>
                              <Switch
                                checked={on}
                                disabled={busy === c.id}
                                onCheckedChange={(v: boolean) => void setCapability(c, type, cap.id, v)}
                                aria-label={cap.label}
                              />
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <details className="text-xs text-muted-foreground">
                      <summary className="cursor-pointer touch:py-2">Granted scopes ({c.scopes.length}) · last used {when(c.lastUsedAt)} · last tested {when(c.lastTestedAt)}</summary>
                      <ul className="mt-1.5 flex flex-col gap-0.5 font-mono">
                        {c.scopes.length === 0 ? <li>Notion has no OAuth scopes: access is the pages you shared during sign-in.</li> : c.scopes.map((s) => <li key={s}>{s}</li>)}
                      </ul>
                    </details>
                  </>
                )}
              </div>
            );
          })}
          </CardGrid>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="connector-defaults">Defaults per workload</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            New tasks of a workload get these connectors pre-selected; each task can change it. Saved repositories can set
            their own default, which wins. Tasks never get a connector they didn&apos;t select.
          </p>
          {data.workloads.map((w) => (
            <div key={w.id} className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <span className="w-24 text-sm font-medium">{w.label}</span>
              {data.types.map((t) => (
                <label key={t.id} className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={(defaults[w.id] ?? []).includes(t.id)}
                    onChange={(e) =>
                      setDefaults((cur) => {
                        const set = new Set(cur[w.id] ?? []);
                        if (e.target.checked) set.add(t.id);
                        else set.delete(t.id);
                        return { ...cur, [w.id]: data.types.map((x) => x.id).filter((id) => set.has(id)) };
                      })
                    }
                  />
                  {t.name}
                </label>
              ))}
            </div>
          ))}
          <div>
            <Button size="sm" onClick={() => void saveDefaults()}>Save defaults</Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="oauth-apps">OAuth apps</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            Connectors sign in through your own OAuth apps. Environment variables win over values entered here.
          </p>
          {data.oauthApps.map((a) => (
            <div key={a.id} className="rounded-lg border border-border p-4 flex flex-col gap-3">
              <div className="flex items-center gap-2 font-medium">
                {a.name}
                {a.configured ? <Badge variant="outline">Configured{a.source === "env" ? " (env)" : ""}</Badge> : <Badge variant="outline">Not configured</Badge>}
                <a href={a.consoleUrl} target="_blank" rel="noreferrer" className="ml-auto text-xs underline inline-flex items-center gap-1">
                  Open console <ExternalLink className="size-3" />
                </a>
              </div>
              <p className="text-xs text-muted-foreground">{APP_HINTS[a.id]}</p>
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Redirect URI</Label>
                <div className="flex gap-2">
                  <Input readOnly value={a.redirectUri} className="font-mono text-xs" />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void navigator.clipboard.writeText(a.redirectUri).then(() => toast.success("Copied"))}
                    aria-label="Copy redirect URI"
                  >
                    <Copy className="size-3.5" />
                  </Button>
                </div>
              </div>
              {a.source === "env" ? (
                <p className="text-xs text-muted-foreground">
                  Set by <code>{a.envClientId}</code> / <code>{a.envClientSecret}</code> (client id {a.clientId}).
                </p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <Label className="text-xs">Client ID</Label>
                    <Input
                      value={apps[a.id]?.clientId ?? ""}
                      onChange={(e) => setApps((cur) => ({ ...cur, [a.id]: { ...cur[a.id], clientId: e.target.value } }))}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label className="text-xs">Client secret</Label>
                    <Input
                      type="password"
                      placeholder={a.configured ? "unchanged" : ""}
                      value={apps[a.id]?.clientSecret ?? ""}
                      onChange={(e) => setApps((cur) => ({ ...cur, [a.id]: { ...cur[a.id], clientSecret: e.target.value } }))}
                    />
                  </div>
                  <div>
                    <Button size="sm" onClick={() => void saveApp(a.id)}>Save</Button>
                  </div>
                  <p className="text-xs text-muted-foreground sm:col-span-2">
                    Or set <code>{a.envClientId}</code> and <code>{a.envClientSecret}</code> in the app and worker environment.
                  </p>
                </div>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
      <VaultSection />
    </div>
  );
}
