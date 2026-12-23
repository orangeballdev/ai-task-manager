"use client";
import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CardGrid } from "@/components/ui/card-grid";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm-dialog";
import { Server, Trash2, Pencil, Plus, PlugZap, ShieldCheck, CheckCircle2, KeyRound, XCircle, Loader2, LogIn, LogOut } from "lucide-react";
import type { McpAuthType } from "@/lib/mcp-server-oauth";
import {
  MCP_SECRET_MASK,
  MCP_GUARDRAILS_MAX,
  MCP_SERVER_NAME_RE,
  MCP_TRANSPORTS,
  MCP_TRANSPORT_LABELS,
  formatKeyValueLines,
  parseKeyValueLines,
  type McpTestResult,
  type McpTestStatus,
  type McpTransport,
  type PublicMcpServer,
} from "@/lib/mcp-servers";

interface FormState {
  name: string;
  description: string;
  transport: McpTransport;
  command: string;
  /** One argument per line. */
  args: string;
  /** KEY=value lines. */
  env: string;
  url: string;
  /** Header: value lines. */
  headers: string;
  /** Rules the agent must follow with this server's tools. */
  guardrails: string;
  enabled: boolean;
  authType: McpAuthType;
  /** Only for servers without dynamic client registration; blank = register automatically. */
  oauthClientId: string;
  oauthClientSecret: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  description: "",
  transport: "stdio",
  command: "",
  args: "",
  env: "",
  url: "",
  headers: "",
  guardrails: "",
  enabled: true,
  authType: "none",
  oauthClientId: "",
  oauthClientSecret: "",
};

function toForm(s: PublicMcpServer): FormState {
  return {
    name: s.name,
    description: s.description ?? "",
    transport: s.transport,
    command: s.command ?? "",
    args: s.args.join("\n"),
    env: formatKeyValueLines(s.env, "env"),
    url: s.url ?? "",
    headers: formatKeyValueLines(s.headers, "headers"),
    guardrails: s.guardrails ?? "",
    enabled: s.enabled,
    authType: s.authType,
    oauthClientId: s.oauth?.clientId ?? "",
    oauthClientSecret: s.oauth?.hasClientSecret ? MCP_SECRET_MASK : "",
  };
}

const AUTH_TYPE_LABELS: Record<McpAuthType, string> = {
  none: "Headers only (API key, token, or none)",
  oauth: "OAuth sign-in",
};

/** "Signed in · token renews automatically" style line for an OAuth server. */
function oauthStatus(s: PublicMcpServer): string {
  const o = s.oauth;
  if (!o?.connected) return "Not signed in — agents run without this server until you sign in";
  const since = o.connectedAt ? `signed in ${timeAgo(o.connectedAt)}` : "signed in";
  if (o.canRefresh) return `${since} · token renews automatically`;
  if (o.expiresAt) {
    return new Date(o.expiresAt).getTime() < Date.now()
      ? `${since} · token expired, sign in again`
      : `${since} · token expires ${new Date(o.expiresAt).toLocaleString()}`;
  }
  return since;
}

const TEST_STATUS_LABEL: Record<McpTestStatus, string> = {
  connected: "Connected",
  auth_required: "Not authenticated",
  error: "Connection failed",
};

function TestStatusIcon({ status, className = "size-4" }: { status: McpTestStatus; className?: string }) {
  if (status === "connected") return <CheckCircle2 className={`${className} text-green-600 dark:text-green-500`} />;
  if (status === "auth_required") return <KeyRound className={`${className} text-amber-600 dark:text-amber-500`} />;
  return <XCircle className={`${className} text-destructive`} />;
}

function timeAgo(when: string | Date): string {
  const secs = Math.max(0, Math.round((Date.now() - new Date(when).getTime()) / 1000));
  if (secs < 60) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Full result of a test run, shown in the form and under a row after "Test". */
function TestResultPanel({ result }: { result: McpTestResult }) {
  return (
    <div className="rounded-md border border-border bg-muted/40 p-3 flex flex-col gap-1.5 text-sm" role="status">
      <span className="flex items-center gap-2 font-medium">
        <TestStatusIcon status={result.status} /> {TEST_STATUS_LABEL[result.status]}
        <span className="text-xs font-normal text-muted-foreground">({(result.durationMs / 1000).toFixed(1)}s)</span>
      </span>
      <span className="text-xs text-muted-foreground break-words">{result.message}</span>
      {result.protocolVersion && (
        <span className="text-xs text-muted-foreground">Protocol {result.protocolVersion}</span>
      )}
      {result.tools && result.tools.length > 0 && (
        <span className="text-xs text-muted-foreground font-mono break-words">
          {result.tools.slice(0, 30).join(", ")}{result.tools.length > 30 ? `, … (+${result.tools.length - 30})` : ""}
        </span>
      )}
    </div>
  );
}

function summary(s: PublicMcpServer): string {
  if (s.transport === "stdio") return [s.command, ...s.args].filter(Boolean).join(" ");
  return s.url ?? "";
}

export default function McpServersSettingsPage() {
  const [servers, setServers] = useState<PublicMcpServer[]>([]);
  const [loading, setLoading] = useState(true);
  // null = form closed, "new" = adding, otherwise the id being edited.
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  // Result of "Test connection" in the form (unsaved config).
  const [formTest, setFormTest] = useState<McpTestResult | null>(null);
  const [formTesting, setFormTesting] = useState(false);
  // Per-row "Test" runs: ids in flight, and the latest full result to show under the row.
  const [rowTesting, setRowTesting] = useState<Set<string>>(new Set());
  const [rowResults, setRowResults] = useState<Record<string, McpTestResult>>({});
  // Server ids whose OAuth sign-in is being started / signed out.
  const [rowSigningIn, setRowSigningIn] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/mcp-servers");
      if (!res.ok) throw new Error("Failed");
      setServers(await res.json());
    } catch {
      toast.error("Failed to load MCP servers");
    } finally {
      setLoading(false);
    }
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; setState is in a Promise, not synchronously in the effect body
  useEffect(() => { void load(); }, [load]);

  // Back from an OAuth sign-in (/api/mcp-servers/oauth/callback): say how it went, then tidy the URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("oauth");
    if (!outcome) return;
    if (outcome === "connected") toast.success(`Signed in to "${params.get("server") ?? "server"}" — agents can use it from the next run`);
    else toast.error(`OAuth sign-in failed: ${params.get("message") ?? "unknown error"}`);
    window.history.replaceState(null, "", window.location.pathname + window.location.hash);
  }, []);

  /** Start an OAuth sign-in: the browser goes to the provider and comes back here. */
  async function startSignIn(id: string, name: string) {
    setRowSigningIn((prev) => new Set(prev).add(id));
    try {
      const res = await fetch(`/api/mcp-servers/${id}/oauth`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.authorizationUrl) throw new Error(data.error || "Couldn't start the sign-in");
      window.location.assign(data.authorizationUrl);
    } catch (err) {
      toast.error(`${name}: ${err instanceof Error ? err.message : "Couldn't start the sign-in"}`);
      setRowSigningIn((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  async function handleSignOut(s: PublicMcpServer) {
    const ok = await confirm({
      title: "Sign out?",
      description: `The stored OAuth token for "${s.name}" is deleted. Tasks run without this server until you sign in again.`,
      confirmLabel: "Sign out",
      variant: "destructive",
    });
    if (!ok) return;
    try {
      const res = await fetch(`/api/mcp-servers/${s.id}/oauth`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed");
      setServers((prev) => prev.map((x) => (x.id === s.id ? data : x)));
      toast.success(`Signed out of "${s.name}"`);
    } catch {
      toast.error("Failed to sign out");
    }
  }

  function openNew() {
    setForm(EMPTY_FORM);
    setFormTest(null);
    setEditing("new");
  }

  function openEdit(s: PublicMcpServer) {
    setForm(toForm(s));
    setFormTest(null);
    setEditing(s.id);
  }

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  /** The API body for the current form, or null (after a toast) when it's invalid. */
  function buildBody(): Record<string, unknown> | null {
    const name = form.name.trim();
    if (!MCP_SERVER_NAME_RE.test(name)) {
      toast.error("Name may only contain letters, numbers, '-' and '_'");
      return null;
    }
    if (form.guardrails.trim().length > MCP_GUARDRAILS_MAX) {
      toast.error(`Guardrails can be at most ${MCP_GUARDRAILS_MAX} characters`);
      return null;
    }
    const body: Record<string, unknown> = {
      name,
      description: form.description,
      transport: form.transport,
      guardrails: form.guardrails,
      enabled: form.enabled,
    };
    if (form.transport === "stdio") {
      if (!form.command.trim()) {
        toast.error("Enter the command that starts the server");
        return null;
      }
      const env = parseKeyValueLines(form.env, "env");
      if (!env.ok) {
        toast.error(env.error);
        return null;
      }
      body.command = form.command.trim();
      body.args = form.args.split(/\r?\n/).map((a) => a.trim()).filter(Boolean);
      body.env = env.value;
    } else {
      const headers = parseKeyValueLines(form.headers, "headers");
      if (!headers.ok) {
        toast.error(headers.error);
        return null;
      }
      body.url = form.url.trim();
      body.headers = headers.value;
      body.authType = form.authType;
      if (form.authType === "oauth") {
        body.oauthClientId = form.oauthClientId.trim();
        body.oauthClientSecret = form.oauthClientSecret.trim() === MCP_SECRET_MASK ? MCP_SECRET_MASK : form.oauthClientSecret.trim();
      }
    }
    return body;
  }

  async function handleFormTest() {
    const body = buildBody();
    if (!body) return;
    if (editing && editing !== "new") body.id = editing; // fills in masked secrets server-side
    setFormTesting(true);
    setFormTest(null);
    try {
      const res = await fetch("/api/mcp-servers/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Test failed");
      setFormTest(data.result);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Test failed");
    } finally {
      setFormTesting(false);
    }
  }

  async function handleRowTest(s: PublicMcpServer) {
    setRowTesting((prev) => new Set(prev).add(s.id));
    try {
      const res = await fetch(`/api/mcp-servers/${s.id}/test`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Test failed");
      const result = data.result as McpTestResult;
      setRowResults((prev) => ({ ...prev, [s.id]: result }));
      setServers((prev) => prev.map((x) => (x.id === s.id ? data.server : x)));
      if (result.status === "connected") toast.success(`${s.name}: ${result.message}`);
      else toast.error(`${s.name}: ${TEST_STATUS_LABEL[result.status]}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Test failed");
    } finally {
      setRowTesting((prev) => {
        const next = new Set(prev);
        next.delete(s.id);
        return next;
      });
    }
  }

  async function handleSave() {
    const body = buildBody();
    if (!body) return;
    const name = body.name as string;

    setSaving(true);
    try {
      const isNew = editing === "new";
      const res = await fetch(isNew ? "/api/mcp-servers" : `/api/mcp-servers/${editing}`, {
        method: isNew ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save MCP server");
      const saved = data as PublicMcpServer;
      if (saved.authType === "oauth" && !saved.oauth?.connected) {
        // Straight on to the provider's sign-in page; the callback brings the user back here.
        toast.info(`Saved "${name}" — opening the sign-in page…`);
        setEditing(null);
        await startSignIn(saved.id, name);
        await load();
        return;
      }
      toast.success(isNew ? `Added "${name}"` : `Saved "${name}"`);
      setEditing(null);
      if (!isNew) {
        // Saving may have reset the stored test result; drop the stale full result too.
        setRowResults((prev) => {
          const next = { ...prev };
          delete next[editing as string];
          return next;
        });
      }
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save MCP server");
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(s: PublicMcpServer, enabled: boolean) {
    setServers((prev) => prev.map((x) => (x.id === s.id ? { ...x, enabled } : x)));
    try {
      const res = await fetch(`/api/mcp-servers/${s.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw new Error("Failed");
    } catch {
      setServers((prev) => prev.map((x) => (x.id === s.id ? { ...x, enabled: s.enabled } : x)));
      toast.error("Failed to update MCP server");
    }
  }

  async function handleDelete(s: PublicMcpServer) {
    const ok = await confirm({
      title: "Remove MCP server?",
      description: `"${s.name}" will no longer be available to tasks. Tasks already running keep it until they finish.`,
      confirmLabel: "Remove",
      variant: "destructive",
    });
    if (!ok) return;
    try {
      const res = await fetch(`/api/mcp-servers/${s.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed");
      setServers((prev) => prev.filter((x) => x.id !== s.id));
      if (editing === s.id) setEditing(null);
      toast.success("MCP server removed");
    } catch {
      toast.error("Failed to remove MCP server");
    }
  }

  const isRemote = form.transport !== "stdio";

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="pt-6 flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">
            Connect agents to external MCP (Model Context Protocol) servers — databases, issue trackers, docs,
            browsers, internal APIs. Every <strong>enabled</strong> server is attached to each task run, so the
            agent can call its tools alongside its built-in ones. Changes apply from the next run.
          </p>
          <p className="text-sm text-muted-foreground">
            Supported by the Claude CLI and Codex CLI providers (Codex doesn&apos;t support legacy SSE servers).
            API-based providers run without them. Local (stdio) servers are started on the worker host, so their
            command must be installed there.
          </p>
          <p className="text-sm text-muted-foreground">
            The assistant on the Chat page can use every server that is switched on, with any provider. Tools a server
            marks as read-only run straight away; anything else asks you first. Local (stdio) servers must also be
            installed where the app itself runs.
          </p>
          <p className="text-sm text-muted-foreground">
            Use <strong>Test</strong> to check a server is reachable and accepts its credentials, and
            <strong> Guardrails</strong> to give agents rules for a server, e.g. &ldquo;never publish a piece of
            content&rdquo; for a social media server.
          </p>
        </CardContent>
      </Card>

      <Card id="mcp-servers" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="flex items-center justify-between gap-2 text-base">
            <span className="flex items-center gap-2">
              <Server className="size-4 text-muted-foreground" /> MCP Servers
            </span>
            {editing === null && (
              <Button size="sm" onClick={openNew}>
                <Plus className="size-4" /> Add server
              </Button>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          {editing !== null && (
            <div className="rounded-md border border-border p-4 flex flex-col gap-4">
              <p className="text-sm font-medium">{editing === "new" ? "Add MCP server" : `Edit "${form.name}"`}</p>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="mcp-server-name">Name</Label>
                  <Input
                    id="mcp-server-name"
                    value={form.name}
                    onChange={(e) => set("name", e.target.value)}
                    placeholder="e.g. linear"
                  />
                  <p className="text-xs text-muted-foreground">Letters, numbers, - and _. Tools appear as mcp__{form.name || "name"}__&lt;tool&gt;.</p>
                </div>
                <div className="flex flex-col gap-2">
                  <Label>Type</Label>
                  <Select value={form.transport} onValueChange={(v) => { if (v) set("transport", v as McpTransport); }}>
                    <SelectTrigger><SelectValue>{MCP_TRANSPORT_LABELS[form.transport]}</SelectValue></SelectTrigger>
                    <SelectContent>
                      {MCP_TRANSPORTS.map((t) => (
                        <SelectItem key={t} value={t}>{MCP_TRANSPORT_LABELS[t]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="mcp-server-description">Description (optional)</Label>
                <Input
                  id="mcp-server-description"
                  value={form.description}
                  onChange={(e) => set("description", e.target.value)}
                  placeholder="What it's for — included in the agent's prompt"
                />
              </div>

              {isRemote ? (
                <>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="mcp-server-url">URL</Label>
                    <Input
                      id="mcp-server-url"
                      value={form.url}
                      onChange={(e) => set("url", e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                    />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label>Authentication</Label>
                    <Select value={form.authType} onValueChange={(v) => { if (v) set("authType", v as McpAuthType); }}>
                      <SelectTrigger><SelectValue>{AUTH_TYPE_LABELS[form.authType]}</SelectValue></SelectTrigger>
                      <SelectContent>
                        {(Object.keys(AUTH_TYPE_LABELS) as McpAuthType[]).map((t) => (
                          <SelectItem key={t} value={t}>{AUTH_TYPE_LABELS[t]}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {form.authType === "oauth" && (
                      <p className="text-xs text-muted-foreground">
                        For servers you sign in to in a browser, such as Notion (https://mcp.notion.com/mcp). After saving
                        you&apos;re sent to the provider to sign in. The token is stored here, renewed automatically and given
                        to every task run and used by the assistant chat. They act as the account you sign in with.
                      </p>
                    )}
                  </div>
                  {form.authType === "oauth" && (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="flex flex-col gap-2">
                        <Label htmlFor="mcp-server-client-id">OAuth client ID (optional)</Label>
                        <Input
                          id="mcp-server-client-id"
                          value={form.oauthClientId}
                          onChange={(e) => set("oauthClientId", e.target.value)}
                          placeholder="Registered automatically"
                          className="font-mono text-xs"
                        />
                        <p className="text-xs text-muted-foreground">
                          Leave blank unless the provider doesn&apos;t support automatic registration. Then register an
                          app with it using the redirect URL{" "}
                          <code className="break-all">{typeof window !== "undefined" ? `${window.location.origin}/api/mcp-servers/oauth/callback` : "/api/mcp-servers/oauth/callback"}</code>.
                        </p>
                      </div>
                      <div className="flex flex-col gap-2">
                        <Label htmlFor="mcp-server-client-secret">OAuth client secret (optional)</Label>
                        <Input
                          id="mcp-server-client-secret"
                          type="password"
                          value={form.oauthClientSecret}
                          onChange={(e) => set("oauthClientSecret", e.target.value)}
                          disabled={!form.oauthClientId.trim()}
                          className="font-mono text-xs"
                        />
                      </div>
                    </div>
                  )}
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="mcp-server-headers">{form.authType === "oauth" ? "Extra headers (optional, one per line)" : "Headers (one per line)"}</Label>
                    <Textarea
                      id="mcp-server-headers"
                      value={form.headers}
                      onChange={(e) => set("headers", e.target.value)}
                      placeholder="Authorization: Bearer …"
                      className="font-mono text-xs min-h-20"
                    />
                    <p className="text-xs text-muted-foreground">Values are stored as secrets and shown masked; leave a masked value as-is to keep it.</p>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="mcp-server-command">Command</Label>
                    <Input
                      id="mcp-server-command"
                      value={form.command}
                      onChange={(e) => set("command", e.target.value)}
                      placeholder="npx"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="mcp-server-args">Arguments (one per line)</Label>
                    <Textarea
                      id="mcp-server-args"
                      value={form.args}
                      onChange={(e) => set("args", e.target.value)}
                      placeholder={"-y\n@modelcontextprotocol/server-postgres\npostgresql://localhost/mydb"}
                      className="font-mono text-xs min-h-20"
                    />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="mcp-server-env">Environment variables (KEY=value, one per line)</Label>
                    <Textarea
                      id="mcp-server-env"
                      value={form.env}
                      onChange={(e) => set("env", e.target.value)}
                      placeholder="API_TOKEN=…"
                      className="font-mono text-xs min-h-20"
                    />
                    <p className="text-xs text-muted-foreground">Values are stored as secrets and shown masked; leave a masked value as-is to keep it.</p>
                  </div>
                </>
              )}

              <div className="flex flex-col gap-2">
                <Label htmlFor="mcp-server-guardrails" className="flex items-center gap-1.5">
                  <ShieldCheck className="size-4 text-muted-foreground" /> Guardrails (optional)
                </Label>
                <Textarea
                  id="mcp-server-guardrails"
                  value={form.guardrails}
                  onChange={(e) => set("guardrails", e.target.value)}
                  placeholder={"e.g. Never publish or schedule a piece of content — only create drafts.\nNever delete anything."}
                  className="min-h-20"
                  maxLength={MCP_GUARDRAILS_MAX}
                />
                <p className="text-xs text-muted-foreground">
                  Rules every agent must follow when using this server&apos;s tools. They&apos;re added to the agent&apos;s
                  prompt and take precedence over the task&apos;s own instructions. They guide the agent but aren&apos;t
                  enforced by the server — for hard limits, also restrict the credentials you give it.
                </p>
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" onClick={handleFormTest} disabled={formTesting || saving}>
                    {formTesting ? <Loader2 className="size-4 animate-spin" /> : <PlugZap className="size-4" />}
                    {formTesting ? "Testing…" : "Test connection"}
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    Runs the MCP handshake (initialize → list tools) with these settings, without saving them.
                    {!isRemote && " The command is started on the host running this app."}
                  </span>
                </div>
                {formTest && <TestResultPanel result={formTest} />}
              </div>

              <div className="flex items-center gap-2">
                <Switch id="mcp-server-enabled" checked={form.enabled} onCheckedChange={(v) => set("enabled", v)} />
                <Label htmlFor="mcp-server-enabled">Available to tasks</Label>
              </div>

              <div className="flex gap-2">
                <Button onClick={handleSave} disabled={saving}>
                  {saving ? "Saving…" : isRemote && form.authType === "oauth" && !servers.find((x) => x.id === editing)?.oauth?.connected ? "Save and sign in" : "Save"}
                </Button>
                <Button variant="ghost" onClick={() => setEditing(null)} disabled={saving}>Cancel</Button>
              </div>
            </div>
          )}

          {loading ? (
            <div className="h-16 bg-muted rounded animate-pulse" />
          ) : servers.length === 0 ? (
            <p className="text-sm text-muted-foreground">No MCP servers yet. Add one to make its tools available to tasks and the assistant chat.</p>
          ) : (
            <CardGrid align="start">
              {servers.map((s) => (
                <div key={s.id} className="@container flex flex-col gap-2 rounded-md border border-border px-4 py-3">
                <div className="flex flex-col @lg:flex-row @lg:items-center justify-between gap-3">
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <span className="text-sm font-medium flex flex-wrap items-center gap-2">
                      <span className="min-w-0 break-words">{s.name}</span>
                      <Badge variant="secondary">{s.transport === "stdio" ? "stdio" : s.transport.toUpperCase()}</Badge>
                      {!s.enabled && <Badge variant="outline">Disabled</Badge>}
                      {s.authType === "oauth" && (
                        <Badge variant={s.oauth?.connected ? "secondary" : "outline"} className="gap-1">
                          <KeyRound className="size-3" /> OAuth
                        </Badge>
                      )}
                      {s.guardrails && (
                        <Badge variant="outline" className="gap-1" title={s.guardrails}>
                          <ShieldCheck className="size-3" /> Guardrails
                        </Badge>
                      )}
                    </span>
                    {s.description && <span className="text-xs text-muted-foreground truncate">{s.description}</span>}
                    <span className="text-xs text-muted-foreground font-mono truncate">{summary(s)}</span>
                    {s.authType === "oauth" && (
                      <span className={`text-xs flex items-center gap-1.5 ${s.oauth?.connected ? "text-muted-foreground" : "text-amber-600 dark:text-amber-500"}`}>
                        <KeyRound className="size-3.5 shrink-0" /> <span className="truncate">{oauthStatus(s)}</span>
                      </span>
                    )}
                    {s.lastTest && (
                      <span className="text-xs text-muted-foreground flex items-center gap-1.5 min-w-0" title={s.lastTest.message}>
                        <TestStatusIcon status={s.lastTest.status} className="size-3.5 shrink-0" />
                        <span className="truncate">{TEST_STATUS_LABEL[s.lastTest.status]} · tested {timeAgo(s.lastTest.testedAt)}</span>
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {s.authType === "oauth" && (
                      <Button
                        variant={s.oauth?.connected ? "ghost" : "default"}
                        size="sm"
                        onClick={() => void startSignIn(s.id, s.name)}
                        disabled={rowSigningIn.has(s.id)}
                        aria-label={`${s.oauth?.connected ? "Sign in again to" : "Sign in to"} ${s.name}`}
                      >
                        {rowSigningIn.has(s.id) ? <Loader2 className="size-4 animate-spin" /> : <LogIn className="size-4" />}
                        {s.oauth?.connected ? "Reconnect" : "Sign in"}
                      </Button>
                    )}
                    {s.authType === "oauth" && s.oauth?.connected && (
                      <Button variant="ghost" size="sm" onClick={() => void handleSignOut(s)} aria-label={`Sign out of ${s.name}`}>
                        <LogOut className="size-4" />
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void handleRowTest(s)}
                      disabled={rowTesting.has(s.id)}
                      aria-label={`Test connection to ${s.name}`}
                    >
                      {rowTesting.has(s.id) ? <Loader2 className="size-4 animate-spin" /> : <PlugZap className="size-4" />}
                      {rowTesting.has(s.id) ? "Testing…" : "Test"}
                    </Button>
                    <Switch
                      checked={s.enabled}
                      onCheckedChange={(v) => void handleToggle(s, v)}
                      aria-label={`${s.enabled ? "Disable" : "Enable"} ${s.name}`}
                    />
                    <Button variant="ghost" size="sm" onClick={() => openEdit(s)} aria-label={`Edit ${s.name}`}>
                      <Pencil className="size-4" />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => handleDelete(s)} aria-label={`Remove ${s.name}`}>
                      <Trash2 className="size-4 text-destructive" />
                    </Button>
                  </div>
                </div>
                {rowResults[s.id] && <TestResultPanel result={rowResults[s.id]} />}
                </div>
              ))}
            </CardGrid>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
