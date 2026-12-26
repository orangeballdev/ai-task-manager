"use client";

/**
 * The Vault page (/vault) → Vault section: stored secrets (API keys, other values, website
 * logins), their grants to tasks/agents, per-use approval, and the access log. Values are
 * write-only: the API never returns them. See docs/design/secrets-vault.md.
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
import { KeyRound, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import type { PublicSecret, SecretKind } from "@/lib/vault/vault";
import { EmptyValue } from "@/components/EmptyValue";

interface AccessRow {
  id: string;
  secretName: string;
  taskId: string | null;
  taskTitle: string | null;
  action: string;
  outcome: string;
  detail: string | null;
  actor: string | null;
  createdAt: string;
}

interface VaultResponse {
  secrets: PublicSecret[];
  keySource: "env" | "file";
  kinds: Record<SecretKind, { label: string; description: string; injectable: boolean }>;
}

const EMPTY_FORM = { name: "", kind: "api_key" as SecretKind, value: "", envVar: "", description: "", origin: "", username: "", requireApproval: false };

const selectClass = "h-9 touch:h-10 max-w-full rounded-md border border-input bg-transparent px-2 text-sm";

async function send(url: string, method: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, data };
}

export function VaultSection() {
  const [data, setData] = useState<VaultResponse | null>(null);
  const [access, setAccess] = useState<AccessRow[]>([]);
  const [agents, setAgents] = useState<{ id: string; name: string }[]>([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [replace, setReplace] = useState<Record<string, string>>({});
  const [grantForm, setGrantForm] = useState<Record<string, { scope: "task" | "agent"; target: string }>>({});

  const load = useCallback(async () => {
    const [v, a, ag] = await Promise.all([
      fetch("/api/vault/secrets").then((r) => (r.ok ? r.json() : null)),
      fetch("/api/vault/access?limit=50").then((r) => (r.ok ? r.json() : [])),
      fetch("/api/agents").then((r) => (r.ok ? r.json() : [])).catch(() => []),
    ]);
    if (!v) toast.error("Couldn't load the vault");
    setData(v);
    setAccess(Array.isArray(a) ? a : []);
    setAgents(Array.isArray(ag) ? ag.map((x: { id: string; name: string }) => ({ id: x.id, name: x.name })) : []);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
    void load();
  }, [load]);

  async function create() {
    setBusy("create");
    const body: Record<string, unknown> = { name: form.name, kind: form.kind, value: form.value, description: form.description, requireApproval: form.requireApproval };
    if (form.kind === "login") Object.assign(body, { origin: form.origin, username: form.username });
    else if (form.envVar.trim()) body.envVar = form.envVar.trim();
    const r = await send("/api/vault/secrets", "POST", body);
    setBusy(null);
    if (!r.ok) {
      toast.error(String(r.data.error ?? "Couldn't save the secret"));
      return;
    }
    toast.success(`Stored ${form.name}`);
    setForm(EMPTY_FORM);
    setAdding(false);
    await load();
  }

  async function patch(s: PublicSecret, body: Record<string, unknown>, done: string) {
    setBusy(s.id);
    const r = await send(`/api/vault/secrets/${s.id}`, "PATCH", body);
    setBusy(null);
    if (!r.ok) toast.error(String(r.data.error ?? "Couldn't update the secret"));
    else toast.success(done);
    await load();
  }

  async function remove(s: PublicSecret) {
    const ok = await confirm({
      title: `Delete ${s.name}?`,
      description: "The stored value and every grant are deleted. Tasks granted it run without it. The access log is kept.",
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!ok) return;
    const r = await send(`/api/vault/secrets/${s.id}`, "DELETE");
    if (!r.ok) toast.error(String(r.data.error ?? "Couldn't delete the secret"));
    await load();
  }

  async function grant(s: PublicSecret) {
    const g = grantForm[s.id] ?? { scope: "task", target: "" };
    if (!g.target.trim()) return;
    setBusy(s.id);
    const r = await send(`/api/vault/secrets/${s.id}/grants`, "POST", g.scope === "task" ? { scope: "task", taskId: g.target.trim() } : { scope: "agent", agentId: g.target });
    setBusy(null);
    if (!r.ok) toast.error(String(r.data.error ?? "Couldn't grant the secret"));
    else setGrantForm((cur) => ({ ...cur, [s.id]: { scope: g.scope, target: "" } }));
    await load();
  }

  async function revoke(s: PublicSecret, grantId: string) {
    const r = await send(`/api/vault/secrets/${s.id}/grants/${grantId}`, "DELETE");
    if (!r.ok) toast.error(String(r.data.error ?? "Couldn't revoke the grant"));
    await load();
  }

  const kinds = data?.kinds;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="vault" className="flex items-center gap-2 scroll-mt-6">
          <KeyRound className="size-4" /> Vault
        </CardTitle>
        <p className="text-sm text-muted-foreground">
          API keys and other secrets, encrypted at rest and handed only to the tasks and agents you grant them to, as environment
          variables, at run time. They&apos;re never put in the prompt, and every log line is scrubbed of them. Values can be replaced but
          never shown again.
        </p>
        {data?.keySource === "file" && (
          <p className="mt-1 flex items-center gap-1 text-xs text-status-needs">
            <TriangleAlert className="size-3 shrink-0" /> The encryption key is in <code>vault.key</code> next to the database. Set <code>SECRETS_MASTER_KEY</code> in the app and
            worker environment so a copy of the data alone can&apos;t be decrypted.
          </p>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {data?.secrets.length === 0 && !adding && <p className="text-sm text-muted-foreground">No secrets stored yet.</p>}

        {data && data.secrets.length > 0 && <CardGrid align="start">{data.secrets.map((s) => {
          const g = grantForm[s.id] ?? { scope: "task" as const, target: "" };
          return (
            <div key={s.id} className="rounded-lg border border-border p-4 flex flex-col gap-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 font-medium">
                    <code className="break-all">{s.name}</code>
                    <Badge variant="outline">{kinds?.[s.kind]?.label ?? s.kind}</Badge>
                    {s.envVar && <Badge variant="outline">${s.envVar}</Badge>}
                    {s.hint && <span className="text-xs text-muted-foreground">{s.hint}</span>}
                  </div>
                  {s.description && <p className="text-xs text-muted-foreground">{s.description}</p>}
                  {s.kind === "login" && (
                    <p className="text-xs text-muted-foreground">
                      {s.username} at {s.origin}. Only the browser tool may fill it in (coming soon); never injected.
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">Last used: {s.lastUsedAt ? new Date(s.lastUsedAt).toLocaleString() : "never"}</p>
                </div>
                <Button size="sm" variant="ghost" onClick={() => void remove(s)} aria-label={`Delete ${s.name}`}>
                  <Trash2 className="size-4" />
                </Button>
              </div>

              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm">Ask before every use</div>
                  <div className="text-xs text-muted-foreground">Each run that would get it waits in the Inbox until you approve it. One approval covers one run.</div>
                </div>
                <Switch
                  checked={s.requireApproval}
                  disabled={busy === s.id}
                  onCheckedChange={(v: boolean) => void patch(s, { requireApproval: v }, v ? "Approval required before every use" : "No per-use approval")}
                  aria-label="Ask before every use"
                />
              </div>

              <div className="flex flex-col gap-2">
                <div className="text-sm">Granted to</div>
                {s.grants.length === 0 && <p className="text-xs text-muted-foreground">Nothing yet: no task can use it.</p>}
                <div className="flex flex-wrap gap-2">
                  {s.grants.map((gr) => (
                    <span key={gr.id} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 touch:py-0 touch:pr-0 text-xs break-all">
                      {gr.scope === "agent" ? "Agent" : "Task"}: {gr.label ?? gr.taskId ?? gr.agentId}
                      {gr.envVar && <code>${gr.envVar}</code>}
                      <button type="button" className="shrink-0 touch:p-3 text-muted-foreground hover:text-foreground" onClick={() => void revoke(s, gr.id)} aria-label="Revoke">
                        <X className="size-3 touch:size-4" />
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    className={selectClass}
                    value={g.scope}
                    onChange={(e) => setGrantForm((cur) => ({ ...cur, [s.id]: { scope: e.target.value as "task" | "agent", target: "" } }))}
                    aria-label="Grant to"
                  >
                    <option value="task">Task (or recurring template)</option>
                    <option value="agent">Agent</option>
                  </select>
                  {g.scope === "task" ? (
                    <Input
                      className="h-9 w-64 max-w-full"
                      placeholder="Task id"
                      value={g.target}
                      onChange={(e) => setGrantForm((cur) => ({ ...cur, [s.id]: { scope: "task", target: e.target.value } }))}
                    />
                  ) : (
                    <select
                      className={selectClass}
                      value={g.target}
                      onChange={(e) => setGrantForm((cur) => ({ ...cur, [s.id]: { scope: "agent", target: e.target.value } }))}
                      aria-label="Agent"
                    >
                      <option value="">Pick an agent…</option>
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  )}
                  <Button size="sm" variant="outline" disabled={busy === s.id || !g.target} onClick={() => void grant(s)}>
                    Grant
                  </Button>
                </div>
              </div>

              {s.backend === "builtin" && (
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    type="password"
                    autoComplete="new-password"
                    className="h-9 w-64 max-w-full"
                    placeholder="Replace the value"
                    value={replace[s.id] ?? ""}
                    onChange={(e) => setReplace((cur) => ({ ...cur, [s.id]: e.target.value }))}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy === s.id || !replace[s.id]}
                    onClick={async () => {
                      await patch(s, { value: replace[s.id] }, "Value replaced");
                      setReplace((cur) => ({ ...cur, [s.id]: "" }));
                    }}
                  >
                    Replace
                  </Button>
                </div>
              )}
            </div>
          );
        })}</CardGrid>}

        {adding ? (
          <div className="rounded-lg border border-border p-4 grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Name</Label>
              <Input placeholder="stripe-live" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Kind</Label>
              <select className={selectClass} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as SecretKind })}>
                {kinds &&
                  Object.entries(kinds).map(([id, k]) => (
                    <option key={id} value={id}>
                      {k.label}
                    </option>
                  ))}
              </select>
            </div>
            {kinds && <p className="text-xs text-muted-foreground sm:col-span-2">{kinds[form.kind]?.description}</p>}
            {form.kind === "login" ? (
              <>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Site</Label>
                  <Input placeholder="https://portal.example.com" value={form.origin} onChange={(e) => setForm({ ...form, origin: e.target.value })} />
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Username</Label>
                  <Input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
                </div>
              </>
            ) : (
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Environment variable</Label>
                <Input
                  placeholder={form.name ? form.name.toUpperCase().replace(/[^A-Z0-9_]/g, "_") : "STRIPE_API_KEY"}
                  value={form.envVar}
                  onChange={(e) => setForm({ ...form, envVar: e.target.value.toUpperCase() })}
                />
              </div>
            )}
            <div className="flex flex-col gap-1">
              <Label className="text-xs">{form.kind === "login" ? "Password" : "Value"}</Label>
              <Input type="password" autoComplete="new-password" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} />
            </div>
            <div className="flex flex-col gap-1 sm:col-span-2">
              <Label className="text-xs">Description (shown to the agent)</Label>
              <Input placeholder="Restricted Stripe key: read charges and customers" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <Switch checked={form.requireApproval} onCheckedChange={(v: boolean) => setForm({ ...form, requireApproval: v })} aria-label="Ask before every use" />
              Ask before every use
            </label>
            <div className="flex gap-2 sm:col-span-2">
              <Button size="sm" disabled={busy === "create" || !form.name || !form.value} onClick={() => void create()}>
                Store secret
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setAdding(false);
                  setForm(EMPTY_FORM);
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <Plus className="size-4" /> Add secret
            </Button>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <div className="text-sm font-medium">Access log</div>
          {access.length === 0 ? (
            <p className="text-xs text-muted-foreground">No access yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-left text-muted-foreground">
                  <tr>
                    <th className="py-1 pr-3 font-normal">When</th>
                    <th className="py-1 pr-3 font-normal">Secret</th>
                    <th className="py-1 pr-3 font-normal">Action</th>
                    <th className="py-1 pr-3 font-normal">Outcome</th>
                    <th className="py-1 pr-3 font-normal">Task</th>
                    <th className="py-1 font-normal">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {access.map((a) => (
                    <tr key={a.id} className="border-t border-border align-top">
                      <td className="py-1 pr-3 whitespace-nowrap">{new Date(a.createdAt).toLocaleString()}</td>
                      <td className="py-1 pr-3">
                        <code>{a.secretName}</code>
                      </td>
                      <td className="py-1 pr-3">{a.action}</td>
                      <td className="py-1 pr-3">{a.outcome}</td>
                      <td className="py-1 pr-3">
                        {a.taskId ? (
                          <a className="underline" href={`/tasks/${a.taskId}`}>
                            {a.taskTitle ?? a.taskId}
                          </a>
                        ) : (
                          <EmptyValue />
                        )}
                      </td>
                      <td className="py-1">
                        {a.detail ?? ""}
                        {a.actor ? ` · ${a.actor}` : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
