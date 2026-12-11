"use client";
// Settings → Account → SSH keys: the signed-in account's own keys, used to clone and push
// private repos for the tasks it creates. Keys are generated on the server or imported;
// only the public half is ever shown.
import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/components/ui/confirm-dialog";
import { copyToClipboard } from "@/lib/clipboard";

interface SshKeyRow {
  id: string;
  name: string;
  keyType: string;
  publicKey: string;
  fingerprint: string;
  createdAt: string;
  lastUsedAt: string | null;
}

async function api(url: string, method: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

function fmt(d: string | null) {
  return d ? new Date(d).toLocaleString() : "never";
}

function copy(text: string, what: string) {
  copyToClipboard(text).then(() => toast.success(`${what} copied`), () => toast.error("Failed to copy to clipboard"));
}

export function SshKeysCard() {
  const [keys, setKeys] = useState<SshKeyRow[] | null>(null);
  const [mode, setMode] = useState<"none" | "generate" | "import">("none");
  const [name, setName] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [justAdded, setJustAdded] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setKeys(await api("/api/auth/ssh-keys", "GET"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load SSH keys");
    }
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- async loader; setState happens after an await
  useEffect(() => { void load(); }, [load]);

  function reset() {
    setMode("none");
    setName("");
    setPrivateKey("");
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const created: SshKeyRow = await api(
        "/api/auth/ssh-keys",
        "POST",
        mode === "generate" ? { name, generate: true } : { name, privateKey },
      );
      toast.success(mode === "generate" ? "Key generated. Add its public key to your Git host." : "Key added");
      setJustAdded(created.id);
      reset();
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to add key");
    } finally {
      setBusy(false);
    }
  }

  async function rename(k: SshKeyRow) {
    const next = window.prompt("Rename SSH key", k.name);
    if (next === null || !next.trim() || next.trim() === k.name) return;
    try {
      await api(`/api/auth/ssh-keys/${k.id}`, "PATCH", { name: next });
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to rename");
    }
  }

  async function remove(k: SshKeyRow) {
    const ok = await confirm({
      title: `Delete "${k.name}"?`,
      description: "Tasks you create will no longer be able to use this key. Remove its public key from your Git host too.",
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!ok) return;
    try {
      await api(`/api/auth/ssh-keys/${k.id}`, "DELETE");
      toast.success("SSH key deleted");
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete");
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle id="ssh-keys" className="text-base scroll-mt-24">SSH keys</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Tasks you create (and webhooks and API keys you set up) clone and push private repositories over SSH with these
          keys. Add each key&apos;s public key to GitHub, GitLab or Bitbucket, as a deploy key on one repository or under
          your account&apos;s SSH keys. Private keys stay on the server and are never shown again; the server&apos;s own
          SSH keys are never used.
        </p>

        {keys === null ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : keys.length === 0 ? (
          <p className="text-sm text-muted-foreground">No SSH keys yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {keys.map((k) => (
              <li key={k.id} className={`rounded-md border p-3 flex flex-col gap-2 ${justAdded === k.id ? "border-primary" : "border-border"}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2 min-w-0">
                    <KeyRound className="size-4 mt-0.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{k.name}</p>
                      <p className="text-xs text-muted-foreground font-mono break-all">{k.keyType} · {k.fingerprint}</p>
                      <p className="text-xs text-muted-foreground">Added {fmt(k.createdAt)} · last used {fmt(k.lastUsedAt)}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <Button variant="ghost" size="sm" onClick={() => copy(k.publicKey, "Public key")}>
                      <Copy className="size-3.5 mr-1" /> Public key
                    </Button>
                    <Button variant="ghost" size="icon" className="size-8" onClick={() => rename(k)} aria-label="Rename">
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="size-8 text-destructive hover:text-destructive" onClick={() => remove(k)} aria-label="Delete">
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
                {justAdded === k.id && (
                  <div className="flex flex-col gap-1">
                    <p className="text-xs text-muted-foreground">Add this public key to your Git host:</p>
                    <Textarea readOnly rows={3} value={k.publicKey} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {mode === "none" ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setMode("generate")}>Generate a key</Button>
            <Button size="sm" variant="outline" onClick={() => setMode("import")}>Import an existing key</Button>
          </div>
        ) : (
          <form onSubmit={add} className="flex flex-col gap-3 max-w-xl">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ssh-key-name">Name</Label>
              <Input
                id="ssh-key-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={mode === "generate" ? "e.g. Task manager (work GitLab)" : "e.g. Deploy key for acme/api"}
                autoFocus
                required
              />
            </div>
            {mode === "import" && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="ssh-key-private">Private key</Label>
                <Textarea
                  id="ssh-key-private"
                  rows={6}
                  value={privateKey}
                  onChange={(e) => setPrivateKey(e.target.value)}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  className="font-mono text-xs"
                  required
                />
                <p className="text-xs text-muted-foreground">
                  OpenSSH or PEM (ed25519, RSA or ECDSA), without a passphrase. Tasks run unattended, so a passphrase
                  can&apos;t be typed in.
                </p>
              </div>
            )}
            {mode === "generate" && (
              <p className="text-xs text-muted-foreground">
                Creates an ed25519 key on the server. You&apos;ll get its public key to add to your Git host.
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={busy || !name.trim() || (mode === "import" && !privateKey.trim())}>
                {busy ? "Saving…" : mode === "generate" ? "Generate key" : "Add key"}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={reset}>Cancel</Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
