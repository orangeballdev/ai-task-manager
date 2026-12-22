"use client";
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
import { Database, Trash2, Pencil, Plus, CheckCircle2, XCircle, Loader2 } from "lucide-react";
import { STORAGE_SECRET_MASK, s3FlavorOf, type S3Flavor, type StorageType } from "@/lib/storage";

interface StorageConnectionRow {
  id: string;
  name: string;
  type: string;
  bucket: string;
  region: string;
  endpoint: string | null;
  forcePathStyle: boolean;
  credentialSource: "keys" | "environment";
  accessKeyId: string | null;
  secretAccessKey: string | null;
  hasSecret: boolean;
  defaultPrefix: string | null;
  writable: boolean;
  isEnabled: boolean;
}

interface FormState {
  name: string;
  type: StorageType;
  flavor: S3Flavor;
  bucket: string;
  region: string;
  endpoint: string;
  forcePathStyle: boolean;
  credentialSource: "keys" | "environment";
  accessKeyId: string;
  secretAccessKey: string;
  defaultPrefix: string;
  writable: boolean;
  isEnabled: boolean;
}

const EMPTY_FORM: FormState = {
  name: "",
  type: "s3",
  flavor: "aws",
  bucket: "",
  region: "us-east-1",
  endpoint: "",
  forcePathStyle: false,
  credentialSource: "keys",
  accessKeyId: "",
  secretAccessKey: "",
  defaultPrefix: "",
  writable: true,
  isEnabled: true,
};

function toForm(c: StorageConnectionRow): FormState {
  return {
    name: c.name,
    type: (c.type as StorageType) || "s3",
    flavor: s3FlavorOf(c.endpoint),
    bucket: c.bucket,
    region: c.region,
    endpoint: c.endpoint ?? "",
    forcePathStyle: c.forcePathStyle,
    credentialSource: c.credentialSource,
    accessKeyId: c.accessKeyId ?? "",
    secretAccessKey: c.hasSecret ? STORAGE_SECRET_MASK : "",
    defaultPrefix: c.defaultPrefix ?? "",
    writable: c.writable,
    isEnabled: c.isEnabled,
  };
}

interface TestStep {
  name: string;
  ok: boolean;
  message: string;
}

export default function StorageSettingsPage() {
  const [connections, setConnections] = useState<StorageConnectionRow[]>([]);
  const [loading, setLoading] = useState(true);
  // null = form closed, "new" = adding, otherwise the id being edited.
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; steps: TestStep[] } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/storage-connections");
      if (!res.ok) throw new Error("Failed");
      setConnections(await res.json());
    } catch {
      toast.error("Failed to load storage connections");
    } finally {
      setLoading(false);
    }
  }, []);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; setState is in a Promise, not synchronously in the effect body
  useEffect(() => { void load(); }, [load]);

  function openNew() {
    setForm(EMPTY_FORM);
    setTestResult(null);
    setEditing("new");
  }

  function openEdit(c: StorageConnectionRow) {
    setForm(toForm(c));
    setTestResult(null);
    setEditing(c.id);
  }

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function setFlavor(flavor: S3Flavor) {
    setForm((f) => {
      if (f.flavor === flavor) return f;
      // Only swap the region when it's still the other flavor's untouched default.
      const region =
        flavor === "compatible" && f.region === "us-east-1" ? "auto"
        : flavor === "aws" && f.region === "auto" ? "us-east-1"
        : f.region;
      // Most S3-compatible services need path-style requests; AWS never does.
      return { ...f, flavor, region, forcePathStyle: flavor === "compatible" };
    });
  }

  function buildBody(): Record<string, unknown> {
    return {
      name: form.name.trim(),
      type: form.type,
      bucket: form.bucket.trim(),
      region: form.region.trim(),
      // Amazon S3 always uses the SDK's own endpoint and virtual-hosted addressing.
      endpoint: form.flavor === "compatible" ? form.endpoint.trim() || null : null,
      forcePathStyle: form.flavor === "compatible" ? form.forcePathStyle : false,
      credentialSource: form.credentialSource,
      accessKeyId: form.credentialSource === "keys" ? form.accessKeyId.trim() : null,
      secretAccessKey: form.credentialSource === "keys" ? form.secretAccessKey : null,
      defaultPrefix: form.defaultPrefix.trim() || null,
      writable: form.writable,
      isEnabled: form.isEnabled,
    };
  }

  async function handleSave() {
    if (!form.name.trim()) { toast.error("Name is required"); return; }
    if (!form.bucket.trim()) { toast.error("Bucket is required"); return; }
    if (form.flavor === "compatible" && !form.endpoint.trim()) { toast.error("Endpoint is required for S3-compatible services"); return; }

    setSaving(true);
    try {
      const isNew = editing === "new";
      const res = await fetch(isNew ? "/api/storage-connections" : `/api/storage-connections/${editing}`, {
        method: isNew ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildBody()),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save storage connection");
      toast.success(isNew ? `Added "${form.name.trim()}"` : `Saved "${form.name.trim()}"`);
      setEditing(null);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save storage connection");
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`/api/storage-connections/${editing === "new" ? "new" : editing}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildBody()),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTestResult({ ok: false, steps: [{ name: "Test", ok: false, message: data.error || "Failed to test connection" }] });
        return;
      }
      setTestResult(data);
    } catch (err) {
      setTestResult({ ok: false, steps: [{ name: "Test", ok: false, message: err instanceof Error ? err.message : "Failed to test connection" }] });
    } finally {
      setTesting(false);
    }
  }

  async function handleToggle(c: StorageConnectionRow, isEnabled: boolean) {
    setConnections((prev) => prev.map((x) => (x.id === c.id ? { ...x, isEnabled } : x)));
    try {
      const res = await fetch(`/api/storage-connections/${c.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isEnabled }),
      });
      if (!res.ok) throw new Error("Failed");
    } catch {
      setConnections((prev) => prev.map((x) => (x.id === c.id ? { ...x, isEnabled: c.isEnabled } : x)));
      toast.error("Failed to update storage connection");
    }
  }

  async function handleDelete(c: StorageConnectionRow) {
    const ok = await confirm({
      title: "Remove storage connection?",
      description: `"${c.name}" will no longer be available to tasks. Tasks already configured to use it will fail to stage inputs or upload outputs until it's replaced.`,
      confirmLabel: "Remove",
      variant: "destructive",
    });
    if (!ok) return;
    try {
      const res = await fetch(`/api/storage-connections/${c.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed");
      setConnections((prev) => prev.filter((x) => x.id !== c.id));
      if (editing === c.id) setEditing(null);
      toast.success("Storage connection removed");
    } catch {
      toast.error("Failed to remove storage connection");
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="pt-6 flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">
            Connect S3 or S3-compatible buckets (Amazon S3, Cloudflare R2, MinIO, Backblaze B2, Wasabi, …) that
            tasks can read input files from before a run, and write large outputs to afterwards instead of
            keeping everything in the local Files section.
          </p>
          <p className="text-sm text-muted-foreground">
            Credentials are used only by this app and the worker to talk to the bucket directly — they are
            never handed to the agent running a task, never written into its prompt or workspace, and never
            shown once saved.
          </p>
        </CardContent>
      </Card>

      <Card id="storage-connections" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="flex items-center justify-between gap-2 text-base">
            <span className="flex items-center gap-2">
              <Database className="size-4 text-muted-foreground" /> Storage Connections
            </span>
            {editing === null && (
              <Button size="sm" onClick={openNew}>
                <Plus className="size-4" /> Add connection
              </Button>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          {editing !== null && (
            <div className="rounded-md border border-border p-4 flex flex-col gap-4">
              <p className="text-sm font-medium">{editing === "new" ? "Add storage connection" : `Edit "${form.name}"`}</p>

              <div className="flex flex-col gap-2">
                <Label>Service</Label>
                <div role="radiogroup" aria-label="Service" className="grid gap-2 sm:grid-cols-2">
                  {([
                    { value: "aws", title: "Amazon S3", hint: "A bucket on AWS." },
                    { value: "compatible", title: "S3-compatible", hint: "Cloudflare R2, MinIO, Backblaze B2, Wasabi, DigitalOcean Spaces, …" },
                  ] as const).map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      role="radio"
                      aria-checked={form.flavor === o.value}
                      onClick={() => setFlavor(o.value)}
                      className={`rounded-md border p-3 text-left transition-colors ${
                        form.flavor === o.value ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50"
                      }`}
                    >
                      <span className="block text-sm font-medium">{o.title}</span>
                      <span className="block text-xs text-muted-foreground">{o.hint}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="storage-name">Name</Label>
                <Input id="storage-name" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. render-outputs" />
              </div>

              {form.flavor === "compatible" && (
                <div className="flex flex-col gap-2">
                  <Label htmlFor="storage-endpoint">Endpoint URL</Label>
                  <Input
                    id="storage-endpoint"
                    value={form.endpoint}
                    onChange={(e) => set("endpoint", e.target.value)}
                    placeholder="https://<account-id>.r2.cloudflarestorage.com"
                    className="font-mono text-xs"
                  />
                  <p className="text-xs text-muted-foreground">
                    Your service&apos;s S3 API endpoint — e.g. <code>https://s3.us-west-004.backblazeb2.com</code>,{" "}
                    <code>https://s3.eu-central-1.wasabisys.com</code>, <code>https://nyc3.digitaloceanspaces.com</code> or{" "}
                    <code>http://minio:9000</code>.
                  </p>
                  <div className="flex items-center gap-2 mt-1">
                    <Switch id="storage-path-style" checked={form.forcePathStyle} onCheckedChange={(v) => set("forcePathStyle", v)} />
                    <Label htmlFor="storage-path-style">Path-style requests</Label>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Sends <code>endpoint/bucket/key</code> instead of <code>bucket.endpoint/key</code>. Needed by MinIO and most
                    self-hosted services; R2, B2, Wasabi and Spaces work either way.
                  </p>
                </div>
              )}

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="storage-bucket">Bucket</Label>
                  <Input id="storage-bucket" value={form.bucket} onChange={(e) => set("bucket", e.target.value)} placeholder="my-bucket" className="font-mono text-xs" />
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="storage-region">Region</Label>
                  <Input
                    id="storage-region"
                    value={form.region}
                    onChange={(e) => set("region", e.target.value)}
                    placeholder={form.flavor === "aws" ? "us-east-1" : "auto"}
                    className="font-mono text-xs"
                  />
                  <p className="text-xs text-muted-foreground">
                    {form.flavor === "aws"
                      ? "The bucket's AWS region, e.g. us-east-1 or eu-west-2."
                      : "Whatever your service documents — \"auto\" for R2, the region in the endpoint for B2/Wasabi/Spaces, us-east-1 for MinIO."}
                  </p>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <Label>Credentials</Label>
                <div className="flex flex-col gap-2 text-sm">
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="storage-credential-source"
                      checked={form.credentialSource === "keys"}
                      onChange={() => set("credentialSource", "keys")}
                    />
                    Access key ID / secret access key (or your service&apos;s equivalent API token pair)
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="storage-credential-source"
                      checked={form.credentialSource === "environment"}
                      onChange={() => set("credentialSource", "environment")}
                    />
                    Use the worker&apos;s environment (<code>AWS_ACCESS_KEY_ID</code>/<code>AWS_SECRET_ACCESS_KEY</code>, shared config file
                    {form.flavor === "aws" ? ", or an instance/pod role" : ""})
                  </label>
                </div>
                {form.credentialSource === "keys" && (
                  <div className="grid gap-4 sm:grid-cols-2 mt-2">
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="storage-access-key">Access key ID</Label>
                      <Input id="storage-access-key" value={form.accessKeyId} onChange={(e) => set("accessKeyId", e.target.value)} className="font-mono text-xs" />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="storage-secret-key">Secret access key</Label>
                      <Input
                        id="storage-secret-key"
                        type="password"
                        value={form.secretAccessKey}
                        onChange={(e) => set("secretAccessKey", e.target.value)}
                        className="font-mono text-xs"
                      />
                      <p className="text-xs text-muted-foreground">Shown masked once saved; leave the mask as-is to keep it.</p>
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="storage-prefix">Default prefix (optional)</Label>
                <Input id="storage-prefix" value={form.defaultPrefix} onChange={(e) => set("defaultPrefix", e.target.value)} placeholder="projects/" className="font-mono text-xs" />
                <p className="text-xs text-muted-foreground">Prepended to task input/output paths that don&apos;t specify one of their own.</p>
              </div>

              <div className="flex items-center gap-6">
                <div className="flex items-center gap-2">
                  <Switch id="storage-writable" checked={form.writable} onCheckedChange={(v) => set("writable", v)} />
                  <Label htmlFor="storage-writable">Writable (outputs may be sent here)</Label>
                </div>
                <div className="flex items-center gap-2">
                  <Switch id="storage-enabled" checked={form.isEnabled} onCheckedChange={(v) => set("isEnabled", v)} />
                  <Label htmlFor="storage-enabled">Available to tasks</Label>
                </div>
              </div>

              {testResult && (
                <div className="rounded-md border border-border p-3 flex flex-col gap-2">
                  {testResult.steps.map((step, i) => (
                    <div key={i} className="flex items-start gap-2 text-sm">
                      {step.ok ? (
                        <CheckCircle2 className="size-4 text-green-600 shrink-0 mt-0.5" />
                      ) : (
                        <XCircle className="size-4 text-destructive shrink-0 mt-0.5" />
                      )}
                      <div className="flex flex-col">
                        <span className="font-medium">{step.name}</span>
                        <span className="text-muted-foreground text-xs">{step.message}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex gap-2">
                <Button onClick={handleSave} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
                <Button variant="outline" onClick={handleTest} disabled={testing}>
                  {testing ? <><Loader2 className="size-4 animate-spin" /> Testing…</> : "Test connection"}
                </Button>
                <Button variant="ghost" onClick={() => setEditing(null)} disabled={saving}>Cancel</Button>
              </div>
            </div>
          )}

          {loading ? (
            <div className="h-16 bg-muted rounded animate-pulse" />
          ) : connections.length === 0 ? (
            <p className="text-sm text-muted-foreground">No storage connections yet. Add one to let tasks read inputs from, or write outputs to, a bucket.</p>
          ) : (
            <CardGrid>
              {connections.map((c) => (
                <div key={c.id} className="@container rounded-md border border-border px-4 py-3">
                <div className="flex flex-col @md:flex-row @md:items-center justify-between gap-3">
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <span className="text-sm font-medium flex flex-wrap items-center gap-2">
                      <span className="min-w-0 break-words">{c.name}</span>
                      <Badge variant="secondary">{s3FlavorOf(c.endpoint) === "aws" ? "Amazon S3" : "S3-compatible"}</Badge>
                      {c.writable && <Badge variant="outline">Writable</Badge>}
                      {!c.isEnabled && <Badge variant="outline">Disabled</Badge>}
                    </span>
                    <span className="text-xs text-muted-foreground font-mono truncate">
                      {c.bucket}{c.endpoint ? ` @ ${c.endpoint}` : ` (${c.region})`}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Switch
                      checked={c.isEnabled}
                      onCheckedChange={(v) => void handleToggle(c, v)}
                      aria-label={`${c.isEnabled ? "Disable" : "Enable"} ${c.name}`}
                    />
                    <Button variant="ghost" size="sm" onClick={() => openEdit(c)} aria-label={`Edit ${c.name}`}>
                      <Pencil className="size-4" />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => handleDelete(c)} aria-label={`Remove ${c.name}`}>
                      <Trash2 className="size-4 text-destructive" />
                    </Button>
                  </div>
                </div>
                </div>
              ))}
            </CardGrid>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
