"use client";
import { useState, useEffect, useCallback, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CardGrid } from "@/components/ui/card-grid";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip } from "@/components/ui/tooltip";
import { Badge } from "@/components/ui/badge";
import { Cpu, Stethoscope } from "lucide-react";
import Link from "next/link";
import { PROVIDER_HEALTH_HREF } from "@/lib/provider-health-view";
import { toast } from "sonner";
import type { AIProvider, AIProviderType } from "@/lib/types";
import { ANTHROPIC_MODELS, OPENAI_MODELS, CODEX_MODELS, DEFAULT_ASSISTANT_MODEL } from "@/lib/models";
import { EFFORT_LEVELS, EFFORT_LABELS, normalizeEffort, type TaskEffort } from "@/lib/effort";
import type { ProviderHealthStatus } from "@/lib/health-check";
import { ClaudeLoginPanel } from "@/components/ClaudeLoginPanel";
import { ProviderConnectionTest } from "@/components/ProviderConnectionTest";
import { ProviderCustomPricing } from "@/components/ProviderCustomPricing";
import { ProviderTierModels } from "@/components/ProviderTierModels";
import { defaultTierModels, effectiveTierModels, type StageModelTier, type TierModelMap } from "@/lib/model-tiers";
import { pricingToRows, rowsToPricing, type CustomPriceRow } from "@/lib/custom-pricing";
import { SMART_MODEL_PICKER_SETTING, parseSmartModelSettings } from "@/lib/smart-model";
import { DEFAULT_MEMORY_TOKEN_BUDGET, MAX_MEMORY_TOKEN_BUDGET, MEMORY_TOKEN_BUDGET_SETTING_KEY, parseMemoryBudget } from "@/lib/repo-memory";
import { AUTOCOMPACT_SETTING_KEY, DEFAULT_AUTOCOMPACT_WINDOW, MAX_AUTOCOMPACT_WINDOW, MIN_AUTOCOMPACT_WINDOW, formatCompactWindow, resolveAutoCompactWindow } from "@/lib/auto-compact";
import {
  BACKGROUND_GRACE_SETTING_KEY,
  DEFAULT_BACKGROUND_GRACE_MINUTES,
  MAX_BACKGROUND_GRACE_MINUTES,
  MIN_BACKGROUND_GRACE_MINUTES,
  resolveBackgroundGraceMinutes,
} from "@/lib/providers/cli-background";

async function saveSetting(key: string, value: string) {
  await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, value }),
  });
}

interface ProviderFormState {
  name: string;
  type: AIProviderType;
  apiKey: string;
  apiKeyConfigured: boolean;
  apiKeyEditing: boolean;
  baseUrl: string;
  model: string;
  modelSelectValue: string;
  credentials: string;
  credentialsExist: boolean;
  credentialsEditing: boolean;
  configDir: string | null;
  // claude-pki
  proxyUrl: string;
  pkiCertExists: boolean;
  pkiCertFilename: string | null;
  pkiCertEditing: boolean;
  pkiPassphrase: string;
}

const TYPE_LABELS: Record<AIProviderType, string> = {
  cli: "Claude CLI",
  api: "Anthropic API",
  openai: "OpenAI / Compatible",
  "codex-cli": "Codex CLI (ChatGPT)",
  "claude-pki": "Claude (PKI / mTLS)",
};

interface ProviderFormState {
  name: string;
  type: AIProviderType;
  apiKey: string;
  apiKeyConfigured: boolean;
  apiKeyEditing: boolean;
  baseUrl: string;
  model: string;
  modelSelectValue: string;
  credentials: string;
  credentialsExist: boolean;
  credentialsEditing: boolean;
  configDir: string | null;
  // claude-pki
  proxyUrl: string;
  pkiCertExists: boolean;
  pkiCertFilename: string | null;
  pkiCertEditing: boolean;
  pkiPassphrase: string;
  // Usage cap (subscription CLIs): share of each plan window tasks may use, as typed.
  maxUsagePercent: string;
  // Per-model custom prices (src/lib/custom-pricing.ts), rates as typed.
  customPrices: CustomPriceRow[];
  // Team-stage model tier → model id (src/lib/model-tiers.ts), as typed. Prefilled with the
  // connection's saved mapping, else the suggestion for its type; only sent once edited.
  tierModels: Record<StageModelTier, string>;
  tierModelsTouched: boolean;
}

function tierRow(map: TierModelMap): Record<StageModelTier, string> {
  return { fast: map.fast ?? "", balanced: map.balanced ?? "", strong: map.strong ?? "" };
}

function emptyForm(type: AIProviderType = "cli"): ProviderFormState {
  return {
    name: "",
    type,
    apiKey: "",
    apiKeyConfigured: false,
    apiKeyEditing: false,
    baseUrl: "",
    model: type === "openai" ? "gpt-4o" : type === "codex-cli" ? "gpt-5.6-sol" : DEFAULT_ASSISTANT_MODEL,
    modelSelectValue: type === "openai" ? "gpt-4o" : type === "codex-cli" ? "gpt-5.6-sol" : DEFAULT_ASSISTANT_MODEL,
    credentials: "",
    credentialsExist: false,
    credentialsEditing: false,
    configDir: null,
    proxyUrl: "",
    pkiCertExists: false,
    pkiCertFilename: null,
    pkiCertEditing: false,
    pkiPassphrase: "",
    maxUsagePercent: "100",
    customPrices: [],
    tierModels: tierRow(defaultTierModels(type)),
    tierModelsTouched: false,
  };
}

function providerToForm(p: AIProvider): ProviderFormState {
  const modelId = p.model ?? (p.type === "openai" ? "gpt-4o" : p.type === "codex-cli" ? "gpt-5.6-sol" : DEFAULT_ASSISTANT_MODEL);
  // Treat the saved model as a known selection — dynamic model list will validate it
  return {
    name: p.name,
    type: p.type,
    apiKey: "",
    apiKeyConfigured: p.apiKey === "***",
    apiKeyEditing: false,
    baseUrl: p.baseUrl ?? "",
    model: modelId,
    modelSelectValue: modelId,
    credentials: "",
    credentialsExist: false,
    credentialsEditing: false,
    configDir: null,
    proxyUrl: p.proxyUrl ?? "",
    pkiCertExists: !!p.pkiCertConfigured,
    pkiCertFilename: p.pkiCertFilename ?? null,
    pkiCertEditing: false,
    pkiPassphrase: "",
    maxUsagePercent: String(p.maxUsagePercent ?? 100),
    customPrices: pricingToRows(p.customPricing),
    tierModels: tierRow(p.tierModels ?? effectiveTierModels({ type: p.type, baseUrl: p.baseUrl, model: p.model }).map),
    tierModelsTouched: false,
  };
}

/** Parse the usage-cap field: a whole number 1–100, or null when it isn't one. */
function parseUsageCapField(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return 100;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

function TypeBadge({ type }: { type: AIProviderType }) {
  const colors: Record<AIProviderType, string> = {
    cli: "bg-violet-500/15 text-violet-400",
    api: "bg-blue-500/15 text-blue-400",
    openai: "bg-emerald-500/15 text-emerald-400",
    "codex-cli": "bg-cyan-500/15 text-cyan-400",
    "claude-pki": "bg-amber-500/15 text-amber-400",
  };
  return (
    <span className={`text-xs px-2 py-0.5 rounded-full font-medium whitespace-nowrap ${colors[type]}`}>
      {TYPE_LABELS[type]}
    </span>
  );
}

// Reads a File as a base64 string (without the data: URL prefix)
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const base64 = result.includes(",") ? result.split(",")[1] : result;
      resolve(base64);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function ProviderForm({
  form,
  onChange,
  onSave,
  saving,
  isNew,
  onCancel,
  providerId,
}: {
  form: ProviderFormState;
  onChange: (patch: Partial<ProviderFormState>) => void;
  onSave: () => void | Promise<void>;
  saving: boolean;
  isNew: boolean;
  onCancel: () => void;
  providerId?: string;
}) {
  const [credentialsSaving, setCredentialsSaving] = useState(false);
  const savedCredentialsRef = useRef<string>("");
  const [signingIn, setSigningIn] = useState(false);
  // Bumped after "Sign in with Claude" stores a new login, to reload the credentials below.
  const [credentialsVersion, setCredentialsVersion] = useState(0);
  const [pkiCertSaving, setPkiCertSaving] = useState(false);
  const [pkiFile, setPkiFile] = useState<File | null>(null);
  const staticModels = form.type === "codex-cli" ? CODEX_MODELS : form.type === "openai" ? OPENAI_MODELS : ANTHROPIC_MODELS;
  // Live model list, tagged with the provider + type it was fetched for. A new
  // provider (no ID) or a type change makes the tag stale, so the static list
  // shows until a fresh fetch lands.
  const dynamicModelsKey = providerId ? `${providerId}:${form.type}` : null;
  const [dynamicModels, setDynamicModels] = useState<{ key: string; models: { id: string; label: string }[] } | null>(null);
  const models = dynamicModels && dynamicModels.key === dynamicModelsKey ? dynamicModels.models : staticModels;

  // When editing an existing provider, fetch live model list from the API (no tokens consumed)
  useEffect(() => {
    if (!providerId || !dynamicModelsKey) return;
    let cancelled = false;
    fetch(`/api/providers/${providerId}/models`)
      .then((r) => r.json())
      .then((d: { models: { id: string; label: string }[] }) => {
        if (!cancelled && d.models?.length) setDynamicModels({ key: dynamicModelsKey, models: d.models });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [providerId, dynamicModelsKey]);

  useEffect(() => {
    if (!providerId || (form.type !== "cli" && form.type !== "codex-cli")) return;
    fetch(`/api/providers/${providerId}/credentials`)
      .then((r) => r.json())
      .then((d: { exists: boolean; configDir: string; content: string | null }) => {
        savedCredentialsRef.current = d.content ?? "";
        onChange({ credentialsExist: d.exists, configDir: d.configDir, credentials: d.content ?? "", credentialsEditing: false });
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, credentialsVersion]);

  useEffect(() => {
    if (!providerId || form.type !== "claude-pki") return;
    fetch(`/api/providers/${providerId}/pki-cert`)
      .then((r) => r.json())
      .then((d: { exists: boolean; filename: string | null }) => {
        onChange({ pkiCertExists: d.exists, pkiCertFilename: d.filename });
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, form.type]);

  // Returns false to signal handleSaveAll() should abort (validation or request failure).
  // No-op (returns true) when there's nothing pending to upload.
  async function savePkiCert(opts: { silent?: boolean } = {}): Promise<boolean> {
    if (!pkiFile || !providerId) return true;
    setPkiCertSaving(true);
    try {
      const certBase64 = await readFileAsBase64(pkiFile);
      const res = await fetch(`/api/providers/${providerId}/pki-cert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ certBase64, filename: pkiFile.name, passphrase: form.pkiPassphrase.trim() || null }),
      });
      const data = await res.json() as { ok: boolean; error?: string };
      if (data.ok) {
        if (!opts.silent) toast.success("Certificate saved");
        onChange({ pkiCertExists: true, pkiCertFilename: pkiFile.name, pkiCertEditing: false, pkiPassphrase: "" });
        setPkiFile(null);
        return true;
      }
      toast.error(data.error ?? "Failed to save certificate");
      return false;
    } catch {
      toast.error("Request failed");
      return false;
    } finally {
      setPkiCertSaving(false);
    }
  }

  async function removePkiCert() {
    if (!providerId) return;
    try {
      await fetch(`/api/providers/${providerId}/pki-cert`, { method: "DELETE" });
      onChange({ pkiCertExists: false, pkiCertFilename: null, pkiCertEditing: false });
      toast.success("Certificate removed");
    } catch {
      toast.error("Failed to remove certificate");
    }
  }

  // Returns false to signal handleSaveAll() should abort (validation or request failure).
  // No-op (returns true) when the credentials box is empty or unchanged since the last save.
  async function saveCredentials(opts: { silent?: boolean } = {}): Promise<boolean> {
    if (!providerId) return true;
    const trimmed = form.credentials.trim();
    if (!trimmed || trimmed === savedCredentialsRef.current) return true;
    try { JSON.parse(trimmed); } catch {
      toast.error("Invalid JSON: paste the full contents of the credentials file");
      return false;
    }
    setCredentialsSaving(true);
    try {
      const res = await fetch(`/api/providers/${providerId}/credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credentials: trimmed }),
      });
      const data = await res.json() as { ok: boolean; error?: string };
      if (data.ok) {
        if (!opts.silent) toast.success("Credentials saved");
        savedCredentialsRef.current = trimmed;
        onChange({ credentialsExist: true, credentialsEditing: false });
        return true;
      }
      toast.error(data.error ?? "Failed to save credentials");
      return false;
    } catch {
      toast.error("Request failed");
      return false;
    } finally {
      setCredentialsSaving(false);
    }
  }

  // Single entry point for the bottom "Save Changes" button: persists any pending
  // credentials/certificate uploads first, then the provider-level fields, so the
  // user only ever has one save action to take instead of saving each box separately.
  async function handleSaveAll() {
    const credsOk = await saveCredentials({ silent: true });
    if (!credsOk) return;
    const certOk = await savePkiCert({ silent: true });
    if (!certOk) return;
    await onSave();
  }

  const busy = saving || credentialsSaving || pkiCertSaving;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <Label htmlFor="prov-name">Name</Label>
        <Input
          id="prov-name"
          value={form.name}
          onChange={(e) => onChange({ name: e.target.value })}
          placeholder="e.g. Work Account, Personal CLI, GPT-4o"
          autoFocus
        />
      </div>

      <div className="flex flex-col gap-2">
        <Label>Type</Label>
        <div className="flex flex-wrap gap-2">
          {(["cli", "codex-cli", "api", "openai", "claude-pki"] as AIProviderType[]).map((t) => (
            <Button
              key={t}
              size="sm"
              type="button"
              variant={form.type === t ? "default" : "outline"}
              onClick={() => {
                const defaultModel = t === "openai" ? "gpt-4o" : t === "codex-cli" ? "gpt-5.6-sol" : DEFAULT_ASSISTANT_MODEL;
                onChange({
                  type: t, model: defaultModel, modelSelectValue: defaultModel,
                  ...(!form.tierModelsTouched && { tierModels: tierRow(defaultTierModels(t)) }),
                });
              }}
            >
              {TYPE_LABELS[t]}
            </Button>
          ))}
        </div>
      </div>

      {(form.type === "cli" || form.type === "codex-cli") && (
        <>
          <div className="flex flex-col gap-2">
            <Label htmlFor="prov-max-usage">Max usage</Label>
            <div className="flex items-center gap-2">
              <Input
                id="prov-max-usage"
                type="number"
                inputMode="numeric"
                min={1}
                max={100}
                step={1}
                className="w-24"
                value={form.maxUsagePercent}
                onChange={(e) => onChange({ maxUsagePercent: e.target.value })}
              />
              <span className="text-sm text-muted-foreground">% of each usage window</span>
            </div>
            <p className="text-xs text-muted-foreground">
              Tasks stop using this subscription once its 5-hour or weekly window reaches this level, and resume when that window resets. The rest stays free for your own use. For example, 90 keeps 10% free. 100 means no limit.
              {parseUsageCapField(form.maxUsagePercent) === null && (
                <span className="block text-destructive mt-1">Enter a whole number from 1 to 100.</span>
              )}
            </p>
          </div>
          {!isNew && providerId && (
            <div className="flex flex-col gap-3 border-t border-border pt-4">
              <p className="text-sm font-medium">Credentials</p>
              <p className="text-xs text-muted-foreground">
                {form.type === "codex-cli" ? <>Paste the contents of <code className="bg-muted px-1 rounded">~/.codex/auth.json</code>. It is stored securely and written back to Codex&apos;s native auth location whenever a task runs.</> : <>Sign in with the Claude account this provider should use, or paste the contents of a <code className="bg-muted px-1 rounded">~/.claude/.credentials.json</code> below. Give each task manager instance its own sign-in: copying one login to two instances makes them log each other out.</>}
              </p>
              {form.type === "cli" && (
                signingIn ? (
                  <ClaudeLoginPanel
                    providerId={providerId}
                    onDone={() => { setSigningIn(false); setCredentialsVersion((n) => n + 1); }}
                    onCancel={() => setSigningIn(false)}
                  />
                ) : (
                  <div>
                    <Button size="sm" variant="outline" type="button" onClick={() => setSigningIn(true)}>Sign in with Claude</Button>
                  </div>
                )
              )}
              {form.credentialsExist && !form.credentialsEditing ? (
                <div className="flex items-center justify-between rounded-md border border-border bg-muted/30 px-3 py-2">
                  <span className="text-sm text-muted-foreground font-mono tracking-widest">••••••••••••••••</span>
                  <Button variant="ghost" size="sm" onClick={() => onChange({ credentialsEditing: true })}>Update</Button>
                </div>
              ) : (
                <>
                  <textarea
                    value={form.credentials}
                    onChange={(e) => onChange({ credentials: e.target.value })}
                    placeholder={form.type === "codex-cli" ? '{\n  "tokens": { ... }\n}' : '{\n  "claudeAiOauth": { ... }\n}'}
                    rows={5}
                    className="w-full rounded-md border border-input bg-muted px-3 py-2 text-xs font-mono text-muted-foreground resize-none focus:outline-none focus:ring-1 focus:ring-ring"
                  />
                  <div className="flex items-center gap-2">
                    <p className="text-xs text-muted-foreground">Saved together with the provider when you click Save Changes below.</p>
                    {form.credentialsEditing && (
                      <Button variant="ghost" size="sm" onClick={() => onChange({ credentialsEditing: false, credentials: savedCredentialsRef.current })}>Cancel</Button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}

      {form.type === "claude-pki" && (
        <>
          <div className="flex flex-col gap-2">
            <Label htmlFor="prov-pki-baseurl">Endpoint URL</Label>
            <Input
              id="prov-pki-baseurl"
              value={form.baseUrl}
              onChange={(e) => onChange({ baseUrl: e.target.value })}
              placeholder="https://claude-gateway.internal.example.com"
            />
            <p className="text-xs text-muted-foreground">Base URL of your self-hosted, Anthropic-API-compatible endpoint.</p>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="prov-pki-proxy">HTTP Proxy <span className="text-muted-foreground font-normal">(optional)</span></Label>
            <Input
              id="prov-pki-proxy"
              value={form.proxyUrl}
              onChange={(e) => onChange({ proxyUrl: e.target.value })}
              placeholder="http://proxy.internal:8080"
            />
            <p className="text-xs text-muted-foreground">Requests are tunneled through this proxy; the client certificate is still presented to the endpoint above.</p>
          </div>

          {!isNew && providerId ? (
            <div className="flex flex-col gap-3 border-t border-border pt-4">
              <p className="text-sm font-medium">Client Certificate (.p12)</p>
              <p className="text-xs text-muted-foreground">
                Authenticates to the endpoint via mutual TLS. Upload the client certificate bundle (PKCS#12 / .p12) issued for this provider, plus its passphrase if it has one.
              </p>
              {form.pkiCertExists && !form.pkiCertEditing ? (
                <div className="flex items-center justify-between rounded-md border border-border bg-muted/30 px-3 py-2">
                  <span className="text-sm text-muted-foreground font-mono truncate">{form.pkiCertFilename || "certificate.p12"}</span>
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" onClick={() => onChange({ pkiCertEditing: true })}>Replace</Button>
                    <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={removePkiCert}>Remove</Button>
                  </div>
                </div>
              ) : (
                <>
                  <input
                    type="file"
                    accept=".p12,.pfx"
                    onChange={(e) => setPkiFile(e.target.files?.[0] ?? null)}
                    className="text-sm text-muted-foreground file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-sm file:font-medium file:cursor-pointer cursor-pointer"
                  />
                  <Input
                    type="password"
                    value={form.pkiPassphrase}
                    onChange={(e) => onChange({ pkiPassphrase: e.target.value })}
                    placeholder="Certificate passphrase (if any)"
                  />
                  <div className="flex items-center gap-2">
                    <p className="text-xs text-muted-foreground">
                      {pkiFile ? "Uploaded together with the provider when you click Save Changes below." : "Choose a file, then click Save Changes below to upload it."}
                    </p>
                    {form.pkiCertEditing && (
                      <Button variant="ghost" size="sm" onClick={() => { onChange({ pkiCertEditing: false, pkiPassphrase: "" }); setPkiFile(null); }}>Cancel</Button>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground border-t border-border pt-4">
              Save the provider first, then upload its client certificate below.
            </p>
          )}

          <div className="flex flex-col gap-2">
            <Label htmlFor="prov-pki-apikey">API Key <span className="text-muted-foreground font-normal">(optional)</span></Label>
            {form.apiKeyConfigured && !form.apiKeyEditing ? (
              <div className="flex items-center justify-between rounded-md border border-border bg-muted/30 px-3 py-2">
                <span className="text-sm text-muted-foreground font-mono tracking-widest">••••••••••••••••</span>
                <Button variant="ghost" size="sm" onClick={() => onChange({ apiKeyEditing: true })}>Change</Button>
              </div>
            ) : (
              <div className="flex gap-2 items-end">
                <Input
                  id="prov-pki-apikey"
                  type="password"
                  value={form.apiKey}
                  onChange={(e) => onChange({ apiKey: e.target.value })}
                  placeholder="Only needed if your gateway also checks an API key"
                  autoFocus={form.apiKeyEditing}
                />
                {form.apiKeyEditing && (
                  <Button variant="ghost" onClick={() => onChange({ apiKeyEditing: false, apiKey: "" })}>Cancel</Button>
                )}
              </div>
            )}
            <p className="text-xs text-muted-foreground">The client certificate is the primary credential, only set this if your gateway also validates an API key header.</p>
          </div>
        </>
      )}

      <div className="flex flex-col gap-2">
        <Label>Default Model <span className="text-muted-foreground font-normal">(optional)</span></Label>
        <Select
          value={form.modelSelectValue}
          onValueChange={(v) => {
            if (!v) return;
            onChange({ modelSelectValue: v, model: v !== "custom" ? v : "" });
          }}
        >
          <SelectTrigger><SelectValue placeholder="Select a model…" /></SelectTrigger>
          <SelectContent>
            {models.map((m) => (
              <SelectItem key={m.id} value={m.id}>{m.label} <span className="text-muted-foreground text-xs ml-1">{m.id}</span></SelectItem>
            ))}
            <SelectItem value="custom">Custom…</SelectItem>
          </SelectContent>
        </Select>
        {form.modelSelectValue === "custom" && (
          <Input
            value={form.model}
            onChange={(e) => onChange({ model: e.target.value })}
            placeholder="e.g. my-custom-model-id"
          />
        )}
        <p className="text-xs text-muted-foreground">Used for all tasks on this provider unless overridden per-task.</p>
      </div>

      {(form.type === "api" || form.type === "openai") && (
        <>
          <div className="flex flex-col gap-2">
            <Label htmlFor="prov-apikey">API Key</Label>
            {form.apiKeyConfigured && !form.apiKeyEditing ? (
              <div className="flex items-center justify-between rounded-md border border-border bg-muted/30 px-3 py-2">
                <span className="text-sm text-muted-foreground font-mono tracking-widest">••••••••••••••••</span>
                <Button variant="ghost" size="sm" onClick={() => onChange({ apiKeyEditing: true })}>Change</Button>
              </div>
            ) : (
              <div className="flex gap-2 items-end">
                <Input
                  id="prov-apikey"
                  type="password"
                  value={form.apiKey}
                  onChange={(e) => onChange({ apiKey: e.target.value })}
                  placeholder={form.type === "api" ? "sk-ant-..." : "sk-..."}
                  autoFocus={form.apiKeyEditing}
                />
                {form.apiKeyEditing && (
                  <Button variant="ghost" onClick={() => onChange({ apiKeyEditing: false, apiKey: "" })}>Cancel</Button>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="prov-baseurl">Base URL</Label>
            <Input
              id="prov-baseurl"
              value={form.baseUrl}
              onChange={(e) => onChange({ baseUrl: e.target.value })}
              placeholder={form.type === "api" ? "https://api.anthropic.com" : "https://api.openai.com/v1"}
            />
            <p className="text-xs text-muted-foreground">Optional. Override for custom endpoints.</p>
          </div>

          <ProviderConnectionTest
            type={form.type}
            baseUrl={form.baseUrl}
            apiKey={form.apiKeyConfigured && !form.apiKeyEditing ? "***" : form.apiKey}
            model={form.model}
            providerId={providerId}
          />
        </>
      )}

      <ProviderTierModels
        value={form.tierModels}
        onChange={(tierModels) => onChange({ tierModels, tierModelsTouched: true })}
        models={models}
      />

      <ProviderCustomPricing
        rows={form.customPrices}
        onChange={(customPrices) => onChange({ customPrices })}
        suggestedModel={form.model}
      />

      <div className="flex gap-2 pt-2">
        <Button onClick={handleSaveAll} disabled={busy || !form.name.trim()}>
          {busy ? "Saving…" : isNew ? "Add Provider" : "Save Changes"}
        </Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

function AutoSwitchSettings() {
  const [enabled, setEnabled] = useState(true);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        if (data.auto_switch_provider !== undefined) {
          setEnabled(data.auto_switch_provider !== "false");
        }
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  function toggleEnabled() {
    setEnabled((prev) => {
      const next = !prev;
      saveSetting("auto_switch_provider", next ? "true" : "false")
        .then(() => toast.success("Saved"))
        .catch(() => toast.error("Failed to save"));
      return next;
    });
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="auto-switch-provider" className="text-base scroll-mt-24">Auto-Switch Provider</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          When a task hits a rate limit, automatically retry with another provider that has available capacity.
          If all providers are at their limit, the task is scheduled to resume with whichever provider resets first.
          Tasks using the Smart Provider Picker always move to the next provider it picks, even with this turned off.
        </p>
        <div className="flex items-center gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            onClick={toggleEnabled}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${enabled ? "bg-primary" : "bg-muted-foreground/30"}`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${enabled ? "translate-x-4" : "translate-x-0.5"}`}
            />
          </button>
          <Label className="cursor-pointer" onClick={toggleEnabled}>
            Auto-switch when throttled
          </Label>
        </div>
      </CardContent>
    </Card>
  );
}

function SmartProviderSettings({ onEnabledChange }: { onEnabledChange?: (enabled: boolean) => void }) {
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        if (data.smart_provider_picker !== undefined) {
          const value = data.smart_provider_picker === "true";
          setEnabled(value);
          onEnabledChange?.(value);
        }
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function toggleEnabled() {
    setEnabled((prev) => {
      const next = !prev;
      saveSetting("smart_provider_picker", next ? "true" : "false")
        .then(() => toast.success("Saved"))
        .catch(() => toast.error("Failed to save"));
      onEnabledChange?.(next);
      return next;
    });
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="smart-provider-picker" className="text-base scroll-mt-24">Smart Provider Picker</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Automatically select the best provider for each task at the moment it starts running, based on capability
          expiry and current availability. CLI providers whose credentials (OAuth tokens) are expiring soonest are
          prioritised, this ensures subscription capacity isn&apos;t wasted before credentials rotate. Throttled or
          expired providers are skipped. Because the pick happens at run time (not when the task is created), it
          reflects whatever providers are actually available when the task is picked up, including for retries,
          resumes, and recurring task instances.
        </p>
        <ul className="text-sm text-muted-foreground list-disc ml-4 flex flex-col gap-1">
          <li>Prefers CLI providers with credentials expiring soonest (but still valid)</li>
          <li>Falls back to API / OpenAI providers when no CLI provider is suitable</li>
          <li>Skips any provider currently throttled or with expired credentials</li>
          <li>Never uses a provider marked &quot;excluded from smart pick&quot; below — not even as the default or a fallback — unless a task is pinned to it explicitly</li>
        </ul>
        <div className="flex items-center gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            onClick={toggleEnabled}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${enabled ? "bg-primary" : "bg-muted-foreground/30"}`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${enabled ? "translate-x-4" : "translate-x-0.5"}`}
            />
          </button>
          <Label className="cursor-pointer" onClick={toggleEnabled}>
            Enable smart provider picking by default
          </Label>
        </div>
        {enabled && (
          <p className="text-xs text-muted-foreground bg-muted/50 rounded px-3 py-2">
            Tasks with no provider specified will automatically use the best available provider, chosen when the task
            starts running. You can also select <strong>Smart Provider</strong> explicitly in a task&apos;s Advanced
            Settings.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function Toggle({ checked, onClick, label }: { checked: boolean; onClick: () => void; label: string }) {
  return (
    <div className="flex items-center gap-3">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={onClick}
        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${checked ? "bg-primary" : "bg-muted-foreground/30"}`}
      >
        <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${checked ? "translate-x-4" : "translate-x-0.5"}`} />
      </button>
      <Label className="cursor-pointer" onClick={onClick}>{label}</Label>
    </div>
  );
}

function SmartModelSettings() {
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        setEnabled(parseSmartModelSettings(data[SMART_MODEL_PICKER_SETTING]).enabled);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  function save(key: string, value: boolean) {
    saveSetting(key, value ? "true" : "false")
      .then(() => toast.success("Saved"))
      .catch(() => toast.error("Failed to save"));
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="smart-model-picker" className="text-base scroll-mt-24">Smart Model &amp; Effort Picker</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Run clearly small tasks on a lighter model and lower effort, instead of always using the connection&apos;s
          biggest model. Any task can ask for it with <strong>Smart model</strong> / <strong>Smart effort</strong> in
          Advanced Options; this switch makes it the default for tasks that leave Model or Effort unset. When a task
          starts, it is sized up from its title and description, the number of repos and any attachments. This costs
          no tokens, because no model is asked.
        </p>
        <ul className="text-sm text-muted-foreground list-disc ml-4 flex flex-col gap-1">
          <li>Trivial changes (typos, version bumps, copy tweaks) run on a light model (e.g. Haiku) at low effort</li>
          <li>Simple, contained changes run on a balanced model (e.g. Sonnet) at low effort</li>
          <li>Everything bigger runs on the strongest model (e.g. Opus), with more effort for complex tasks</li>
          <li>Team members are sized for their role: planners and reviewers get the stronger model, docs and summary members a lighter one</li>
          <li>A model or effort chosen on the task itself always wins, and connections pinned to a custom model are left alone</li>
        </ul>
        <Toggle
          checked={enabled}
          label="Use Smart model and Smart effort for tasks that leave them unset"
          onClick={() => {
            const next = !enabled;
            setEnabled(next);
            save(SMART_MODEL_PICKER_SETTING, next);
          }}
        />
        {enabled && (
          <p className="text-xs text-muted-foreground bg-muted/50 rounded px-3 py-2">
            Tasks with Model or Effort on &ldquo;Provider default&rdquo; are picked smartly while this is on. New tasks are
            no longer pre-filled with the default effort.
            Each run&apos;s log says what was picked and why.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function RepoMemorySettings() {
  const [value, setValue] = useState("");
  const [loaded, setLoaded] = useState(false);
  const savedRef = useRef("");

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        const shown = String(parseMemoryBudget(data[MEMORY_TOKEN_BUDGET_SETTING_KEY]));
        setValue(shown);
        savedRef.current = shown;
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  async function commit() {
    const next = String(parseMemoryBudget(value));
    setValue(next);
    if (savedRef.current === next) return;
    try {
      await saveSetting(MEMORY_TOKEN_BUDGET_SETTING_KEY, next);
      savedRef.current = next;
      toast.success("Saved");
    } catch {
      toast.error("Failed to save");
    }
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="repo-memory" className="text-base scroll-mt-24">Repo memory budget</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Lessons learned from reviews (when you request changes, approve after changes, or a failed task is fixed) are
          added to later tasks on the same repository as a short &quot;Repo lessons&quot; list. This caps how many tokens that
          list may use per task; pinned lessons count toward it too. Turn memory on or off per repository, and manage its
          lessons, on the Repositories page.
        </p>
        <div className="flex flex-col gap-2 max-w-xs">
          <Label htmlFor="repo-memory-budget">Tokens per task</Label>
          <Input
            id="repo-memory-budget"
            inputMode="numeric"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onBlur={() => void commit()}
          />
          <p className="text-xs text-muted-foreground">
            0–{MAX_MEMORY_TOKEN_BUDGET}. Default {DEFAULT_MEMORY_TOKEN_BUDGET}. 0 injects nothing (lessons are still learned).
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

function ContextCompactionSettings() {
  const [value, setValue] = useState("");
  const [loaded, setLoaded] = useState(false);
  const savedRef = useRef("");
  const defaultShown = formatCompactWindow(DEFAULT_AUTOCOMPACT_WINDOW);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        const raw = data[AUTOCOMPACT_SETTING_KEY] ?? "";
        const window = resolveAutoCompactWindow(raw);
        const shown = window === null ? "off" : formatCompactWindow(window);
        setValue(shown);
        savedRef.current = raw === "" ? defaultShown : shown;
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, [defaultShown]);

  async function commit(next: string) {
    if (savedRef.current === next) return;
    try {
      await saveSetting(AUTOCOMPACT_SETTING_KEY, next);
      savedRef.current = next;
      toast.success("Saved");
    } catch {
      toast.error("Failed to save");
    }
  }

  const off = value === "off";
  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="context-compaction" className="text-base scroll-mt-24">Context compaction</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Every turn of an agent run re-sends the whole conversation so far. The agent summarises (&quot;compacts&quot;) it once it
          nears this many tokens (or the model&apos;s own context window, if that is smaller), so long runs and follow-up back-and-forths stop paying for stale tool output on every turn.
          Lower = cheaper turns, but the agent keeps less verbatim detail. Without a limit, models with a 1M-token context only
          compact near the top of that window.
        </p>
        <div className="flex items-center gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={!off}
            onClick={() => {
              const next = off ? defaultShown : "off";
              setValue(next);
              void commit(next);
            }}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${!off ? "bg-primary" : "bg-muted-foreground/30"}`}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${!off ? "translate-x-4" : "translate-x-0.5"}`} />
          </button>
          <Label>Limit the context window agents compact at</Label>
        </div>
        {!off && (
          <div className="flex flex-col gap-2 max-w-xs">
            <Label htmlFor="autocompact-window">Compact at (tokens)</Label>
            <Input
              id="autocompact-window"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onBlur={() => {
                const window = resolveAutoCompactWindow(value);
                const next = window === null ? "off" : formatCompactWindow(window);
                setValue(next);
                void commit(next);
              }}
            />
            <p className="text-xs text-muted-foreground">
              {formatCompactWindow(MIN_AUTOCOMPACT_WINDOW)}–{formatCompactWindow(MAX_AUTOCOMPACT_WINDOW)}, e.g. 300k. Default {defaultShown}. Applies to every provider from the next run.
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function BackgroundGraceSettings() {
  const [value, setValue] = useState("");
  const [loaded, setLoaded] = useState(false);
  const savedRef = useRef("");

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        const raw = data[BACKGROUND_GRACE_SETTING_KEY] ?? "";
        const shown = raw ? String(resolveBackgroundGraceMinutes(raw)) : "";
        setValue(shown);
        savedRef.current = shown;
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  async function commit() {
    const next = value.trim() ? String(resolveBackgroundGraceMinutes(value)) : "";
    setValue(next);
    if (savedRef.current === next) return;
    try {
      await saveSetting(BACKGROUND_GRACE_SETTING_KEY, next);
      savedRef.current = next;
      toast.success("Saved");
    } catch {
      toast.error("Failed to save");
    }
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="background-grace" className="text-base scroll-mt-24">Background task grace period</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          When a Claude agent ends its turn while a command it started in the background is still running, the task waits for
          that command so the agent can pick up its result. If it&apos;s still running after this many minutes, the leftover
          processes (and everything they started) are stopped and the task finishes on the agent&apos;s final result, instead of
          staying In Progress until the task timeout.
        </p>
        <div className="flex flex-col gap-2 max-w-xs">
          <Label htmlFor="background-grace-minutes">Wait at most (minutes)</Label>
          <Input
            id="background-grace-minutes"
            inputMode="numeric"
            placeholder={String(DEFAULT_BACKGROUND_GRACE_MINUTES)}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onBlur={() => void commit()}
          />
          <p className="text-xs text-muted-foreground">
            {MIN_BACKGROUND_GRACE_MINUTES}–{MAX_BACKGROUND_GRACE_MINUTES} minutes. Default {DEFAULT_BACKGROUND_GRACE_MINUTES}. Applies from the next run.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

function HealthCheckSettings() {
  const [enabled, setEnabled] = useState(true);
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const [model, setModel] = useState("");
  const [loaded, setLoaded] = useState(false);
  const savedRef = useRef<Record<string, string>>({});

  useEffect(() => {
    fetch("/api/providers/health")
      .then((r) => r.json())
      .then((data: { enabled: boolean; intervalMinutes: number; model: string }) => {
        setEnabled(data.enabled);
        setIntervalMinutes(String(data.intervalMinutes || 60));
        setModel(data.model ?? "");
        savedRef.current = {
          health_check_enabled: data.enabled ? "true" : "false",
          health_check_interval_minutes: String(data.intervalMinutes || 60),
          health_check_model: data.model ?? "",
        };
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  async function commit(key: string, value: string) {
    if (savedRef.current[key] === value) return;
    try {
      await saveSetting(key, value);
      savedRef.current[key] = value;
      toast.success("Saved");
    } catch {
      toast.error("Failed to save");
    }
  }

  function toggleEnabled() {
    setEnabled((prev) => {
      const next = !prev;
      void commit("health_check_enabled", next ? "true" : "false");
      return next;
    });
  }

  function commitInterval() {
    const parsed = parseInt(intervalMinutes, 10);
    if (isNaN(parsed) || parsed < 1) {
      toast.error("Interval must be at least 1 minute");
      return;
    }
    void commit("health_check_interval_minutes", String(parsed));
  }

  function commitModel() {
    void commit("health_check_model", model.trim());
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="health-checks" className="text-base scroll-mt-24">Health Checks</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Periodically sends a minimal test prompt to each configured provider to verify authentication and liveness. The header&apos;s stethoscope icon shows the overall result.
        </p>
        <Link href={PROVIDER_HEALTH_HREF} className="inline-flex w-fit items-center gap-1.5 text-sm font-medium text-primary hover:underline">
          <Stethoscope className="size-4" aria-hidden="true" />
          View provider health
        </Link>

        <div className="flex items-center gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            onClick={toggleEnabled}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${enabled ? "bg-primary" : "bg-muted-foreground/30"}`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${enabled ? "translate-x-4" : "translate-x-0.5"}`}
            />
          </button>
          <Label className="cursor-pointer" onClick={toggleEnabled}>
            Enable health checks
          </Label>
        </div>

        {enabled && (
          <>
            <div className="flex flex-col gap-2 max-w-xs">
              <Label htmlFor="hc-interval">Check interval (minutes)</Label>
              <Input
                id="hc-interval"
                type="number"
                min={1}
                value={intervalMinutes}
                onChange={(e) => setIntervalMinutes(e.target.value)}
                onBlur={commitInterval}
                placeholder="60"
              />
              <p className="text-xs text-muted-foreground">How often background health checks run automatically. Default: 60 minutes.</p>
            </div>

            <div className="flex flex-col gap-2 max-w-xs">
              <Label htmlFor="hc-model">Health check model <span className="text-muted-foreground font-normal">(optional)</span></Label>
              <Input
                id="hc-model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                onBlur={commitModel}
                placeholder="Defaults: claude-haiku-4-5-20251001 / gpt-4o-mini"
              />
              <p className="text-xs text-muted-foreground">Override the model used for liveness checks. Leave blank to use the cheapest default per provider type.</p>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

interface WorkerHeartbeatRow {
  id: string;
  hostname: string;
  imageTag: string | null;
  version: string | null;
  capabilities: string[];
  lastSeenAt: string;
  live: boolean;
}

function workerTimeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "just now";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Workers capable of running task workloads (vs. the subscription/API providers above),
 * from their heartbeats — see Settings → Plugins for the plugins they back. */
function WorkersSection() {
  const [workers, setWorkers] = useState<WorkerHeartbeatRow[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/workloads")
      .then((r) => r.json())
      .then((data: { workers: WorkerHeartbeatRow[] }) => { if (!cancelled) setWorkers(data.workers); })
      .catch(() => { if (!cancelled) setWorkers([]); });
    return () => { cancelled = true; };
  }, []);

  return (
    <Card>
      <CardHeader>
        <CardTitle id="workers" className="flex items-center gap-2 text-base scroll-mt-24">
          <Cpu className="size-4 text-muted-foreground" /> Workers
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground mb-3">
          Worker processes (<code className="bg-muted px-1 rounded">npm run worker</code>) and the capabilities each
          one reports — see <a href="/settings/plugins" className="underline">Settings → Plugins</a> for which
          plugins those capabilities unlock.
        </p>
        {workers === null ? (
          <div className="h-16 bg-muted rounded animate-pulse" />
        ) : workers.length === 0 ? (
          <p className="text-sm text-muted-foreground">No worker has reported in yet.</p>
        ) : (
          <div className="flex flex-col divide-y divide-border border border-border rounded-md">
            {workers.map((w) => (
              <div key={w.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-3">
                <div className="flex flex-col gap-0.5 min-w-0">
                  <span className="text-sm font-medium truncate flex items-center gap-2">
                    {w.hostname}
                    {w.imageTag && <Badge variant="secondary">{w.imageTag}</Badge>}
                    {w.live ? (
                      <Badge variant="outline" className="text-green-600 border-green-600/30 bg-green-600/10">Live</Badge>
                    ) : (
                      <Badge variant="outline" className="text-muted-foreground">Stale</Badge>
                    )}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {w.capabilities.length > 0 ? w.capabilities.join(", ") : "No extra capabilities"}
                    {w.version ? ` · v${w.version}` : ""}
                  </span>
                </div>
                <span className="text-xs text-muted-foreground shrink-0">Last seen {workerTimeAgo(w.lastSeenAt)}</span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function MaxOutputTokensSettings() {
  const [value, setValue] = useState("");
  const [loaded, setLoaded] = useState(false);
  const savedRef = useRef<string>("");

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        if (data.claude_code_max_output_tokens) setValue(data.claude_code_max_output_tokens);
        savedRef.current = data.claude_code_max_output_tokens ?? "";
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  async function commit() {
    const trimmed = value.trim();
    if (trimmed && (isNaN(parseInt(trimmed, 10)) || parseInt(trimmed, 10) < 1)) {
      toast.error("Must be a positive number");
      return;
    }
    if (savedRef.current === trimmed) return;
    try {
      await saveSetting("claude_code_max_output_tokens", trimmed);
      savedRef.current = trimmed;
      toast.success("Saved");
    } catch {
      toast.error("Failed to save");
    }
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="max-output-tokens" className="text-base scroll-mt-24">Max Output Tokens (CLI)</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Sets <code className="bg-muted px-1 rounded">CLAUDE_CODE_MAX_OUTPUT_TOKENS</code> for the Claude CLI provider. Raise this if tasks fail with
          &ldquo;response exceeded the output token maximum&rdquo;. Only applies to Claude CLI providers.
        </p>
        <div className="flex flex-col gap-2 max-w-xs">
          <Label htmlFor="max-output-tokens">Max output tokens</Label>
          <Input
            id="max-output-tokens"
            type="number"
            min={1}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onBlur={commit}
            placeholder="32000 (CLI default)"
          />
          <p className="text-xs text-muted-foreground">Leave blank to use the CLI&apos;s default (32,000).</p>
        </div>
      </CardContent>
    </Card>
  );
}

function AgentDelegationSettings() {
  const [enabled, setEnabled] = useState(true);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        if (data.agent_delegation_enabled !== undefined) {
          setEnabled(data.agent_delegation_enabled !== "false");
        }
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  function toggleEnabled() {
    setEnabled((prev) => {
      const next = !prev;
      saveSetting("agent_delegation_enabled", next ? "true" : "false")
        .then(() => toast.success("Saved"))
        .catch(() => toast.error("Failed to save"));
      return next;
    });
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="agent-delegation" className="text-base scroll-mt-24">Agent Delegation</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Tells the agent it can delegate well-scoped pieces of a task to subagents (Claude Code&apos;s built-in Task tool) instead of doing everything inline, and to pick the cheapest model that can reliably do each subagent&apos;s job &mdash; Haiku for simple/mechanical work, Sonnet by default, Opus reserved for the hardest reasoning. The agent still decides, per task, whether delegating actually helps.
        </p>
        <p className="text-xs text-muted-foreground">
          Only applies to Claude CLI providers &mdash; the Anthropic API and OpenAI providers use a fixed tool set with no subagent support, so this has no effect for tasks that run on them.
        </p>
        <div className="flex items-center gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            onClick={toggleEnabled}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${enabled ? "bg-primary" : "bg-muted-foreground/30"}`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${enabled ? "translate-x-4" : "translate-x-0.5"}`}
            />
          </button>
          <Label className="cursor-pointer" onClick={toggleEnabled}>
            Let the agent delegate to subagents with per-agent model selection
          </Label>
        </div>
      </CardContent>
    </Card>
  );
}

function GlobalAgentInstructions() {
  const [instructions, setInstructions] = useState("");
  const [loaded, setLoaded] = useState(false);
  const savedRef = useRef<string>("");

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        if (data.global_agent_instructions) setInstructions(data.global_agent_instructions);
        savedRef.current = data.global_agent_instructions ?? "";
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  async function commitInstructions() {
    const value = instructions.trim();
    if (savedRef.current === value) return;
    try {
      await saveSetting("global_agent_instructions", value);
      savedRef.current = value;
      toast.success("Saved");
    } catch {
      toast.error("Failed to save");
    }
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="global-agent-instructions" className="text-base scroll-mt-24">Global Agent Instructions</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Instructions appended to <em>every</em> task prompt, regardless of provider or task type. Use this for standing conventions that apply globally, e.g. &ldquo;always write unit tests&rdquo;, &ldquo;follow our team style guide&rdquo;, or &ldquo;commit after each logical change&rdquo;. Per-task context and custom system prompts still apply on top of this.
        </p>
        <textarea
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          onBlur={commitInstructions}
          rows={5}
          placeholder={"e.g. Always write unit tests for new functions.\nPrefer TypeScript strict mode.\nCommit after each logical change with a descriptive message."}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono text-foreground resize-y focus:outline-none focus:ring-1 focus:ring-ring"
        />
        <p className="text-xs text-muted-foreground">Leave blank to disable. Changes apply to new task runs; in-progress tasks are unaffected.</p>
      </CardContent>
    </Card>
  );
}

function AssistantModelSettings() {
  const [modelSelectValue, setModelSelectValue] = useState<string>(DEFAULT_ASSISTANT_MODEL);
  const [model, setModel] = useState<string>(DEFAULT_ASSISTANT_MODEL);
  const [loaded, setLoaded] = useState(false);
  const [anthropicModels, setAnthropicModels] = useState<{ id: string; label: string }[]>(ANTHROPIC_MODELS);
  const [openaiModels, setOpenaiModels] = useState<{ id: string; label: string }[]>(OPENAI_MODELS);
  const savedRef = useRef<string>("");

  useEffect(() => {
    // Load saved model setting
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        const saved = data.prompt_builder_model;
        if (saved) {
          setModel(saved);
          setModelSelectValue(saved);
        }
        savedRef.current = saved ?? "";
        setLoaded(true);
      })
      .catch(() => setLoaded(true));

    // Fetch live model lists from Anthropic/OpenAI APIs (free — no tokens consumed)
    fetch("/api/models?type=anthropic")
      .then((r) => r.json())
      .then((d: { models: { id: string; label: string }[] }) => {
        if (d.models?.length) setAnthropicModels(d.models);
      })
      .catch(() => {});

    fetch("/api/models?type=openai")
      .then((r) => r.json())
      .then((d: { models: { id: string; label: string }[] }) => {
        if (d.models?.length) setOpenaiModels(d.models);
      })
      .catch(() => {});
  }, []);

  async function commitModel(value: string) {
    const trimmed = value.trim();
    if (savedRef.current === trimmed) return;
    try {
      await saveSetting("prompt_builder_model", trimmed);
      savedRef.current = trimmed;
      toast.success("Saved");
    } catch {
      toast.error("Failed to save");
    }
  }

  const allKnownModels = [...anthropicModels, ...openaiModels];

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  // If the saved model isn't in the dynamic list, show it as "Custom…" after load
  const isKnown = allKnownModels.some((m) => m.id === modelSelectValue);
  const displayValue = isKnown ? modelSelectValue : (modelSelectValue === "custom" ? "custom" : model ? "custom" : "");

  return (
    <Card>
      <CardHeader>
        <CardTitle id="prompt-builder" className="text-base scroll-mt-24">Prompt Builder</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Model used by the Prompt Builder. This is separate from the model used to run tasks and can also be changed inline in the builder. Chat uses an Anthropic API connection&apos;s model (or the latest Opus).
        </p>

        <div className="flex flex-col gap-2 max-w-sm">
          <Label>Model</Label>
          <Select
            value={displayValue}
            onValueChange={(v) => {
              if (!v) return;
              setModelSelectValue(v);
              if (v !== "custom") {
                setModel(v);
                void commitModel(v);
              }
            }}
          >
            <SelectTrigger><SelectValue placeholder="Select a model…" /></SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectLabel>Anthropic</SelectLabel>
                {anthropicModels.map((m) => (
                  <SelectItem key={m.id} value={m.id}>{m.label} <span className="text-muted-foreground text-xs ml-1">{m.id}</span></SelectItem>
                ))}
              </SelectGroup>
              <SelectGroup>
                <SelectLabel>OpenAI</SelectLabel>
                {openaiModels.map((m) => (
                  <SelectItem key={m.id} value={m.id}>{m.label} <span className="text-muted-foreground text-xs ml-1">{m.id}</span></SelectItem>
                ))}
              </SelectGroup>
              <SelectItem value="custom">Custom…</SelectItem>
            </SelectContent>
          </Select>
          {(displayValue === "custom") && (
            <Input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              onBlur={() => commitModel(model)}
              placeholder="e.g. my-custom-model-id"
            />
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function DefaultEffortSettings() {
  const [effort, setEffort] = useState<TaskEffort | null>(null);
  const [loaded, setLoaded] = useState(false);
  const savedRef = useRef<string>("");

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        const saved = normalizeEffort(data.default_effort);
        setEffort(saved);
        savedRef.current = saved ?? "";
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  async function commit(value: TaskEffort | null) {
    const trimmed = value ?? "";
    if (savedRef.current === trimmed) return;
    try {
      await saveSetting("default_effort", trimmed);
      savedRef.current = trimmed;
      toast.success("Saved");
    } catch {
      toast.error("Failed to save");
    }
  }

  if (!loaded) return <div className="h-24 bg-muted rounded animate-pulse" />;

  return (
    <Card>
      <CardHeader>
        <CardTitle id="default-effort" className="text-base scroll-mt-24">Default Effort</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          The thinking effort level new tasks are pre-filled with in Advanced Options. Passed as <code className="bg-muted px-1 rounded">--effort</code> on the Claude CLI or <code className="bg-muted px-1 rounded">output_config.effort</code> on the Anthropic API. Each task can still override this individually before it&apos;s created.
        </p>
        <div className="flex flex-col gap-2 max-w-xs">
          <Label>Default effort</Label>
          <Select
            value={effort ?? "__default__"}
            onValueChange={(v) => {
              const next = v === "__default__" ? null : (v as TaskEffort);
              setEffort(next);
              void commit(next);
            }}
          >
            <SelectTrigger><SelectValue>{effort ? EFFORT_LABELS[effort] : "Provider default"}</SelectValue></SelectTrigger>
            <SelectContent>
              <SelectItem value="__default__">Provider default</SelectItem>
              {EFFORT_LEVELS.map((level) => (
                <SelectItem key={level} value={level}>{EFFORT_LABELS[level]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">Leave as &ldquo;Provider default&rdquo; to let the CLI/API use its own default effort.</p>
        </div>
      </CardContent>
    </Card>
  );
}

async function fetchProviders(): Promise<AIProvider[]> {
  const res = await fetch("/api/providers");
  return (await res.json()) as AIProvider[];
}

export default function AISettingsPage() {
  const [providers, setProviders] = useState<AIProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | "new" | null>(null);
  const [form, setForm] = useState<ProviderFormState>(emptyForm());
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [smartPickerEnabled, setSmartPickerEnabled] = useState(false);
  const [health, setHealth] = useState<Map<string, ProviderHealthStatus>>(new Map());
  const [signInFor, setSignInFor] = useState<string | null>(null);

  const fetchHealth = useCallback(async () => {
    const res = await fetch("/api/providers/health");
    const data = (await res.json()) as { cache?: { results?: ProviderHealthStatus[] } | null };
    return new Map((data.cache?.results ?? []).map((r) => [r.providerId, r]));
  }, []);

  const loadHealth = useCallback(async () => {
    // The badges are a hint; the page works without them.
    try { setHealth(await fetchHealth()); } catch { /* ignore */ }
  }, [fetchHealth]);

  useEffect(() => {
    let cancelled = false;
    fetchHealth()
      .then((h) => { if (!cancelled) setHealth(h); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [fetchHealth]);

  const loadProviders = useCallback(async () => {
    try {
      setProviders(await fetchProviders());
    } catch {
      toast.error("Failed to load providers");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchProviders()
      .then((data) => { if (!cancelled) setProviders(data); })
      .catch(() => { if (!cancelled) toast.error("Failed to load providers"); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  function startEdit(p: AIProvider) {
    setForm(providerToForm(p));
    setEditingId(p.id);
  }

  function startNew() {
    setForm(emptyForm("cli"));
    setEditingId("new");
  }

  function cancelEdit() {
    setEditingId(null);
  }

  async function setDefault(id: string) {
    try {
      await fetch(`/api/providers/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isDefault: true }),
      });
      await loadProviders();
      toast.success("Default provider updated");
    } catch {
      toast.error("Failed to update default");
    }
  }

  async function toggleEnabled(p: AIProvider) {
    try {
      await fetch(`/api/providers/${p.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isEnabled: !p.isEnabled }),
      });
      await loadProviders();
    } catch {
      toast.error("Failed to update provider");
    }
  }

  async function toggleSmartPickerExclude(p: AIProvider) {
    try {
      await fetch(`/api/providers/${p.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ excludeFromSmartPicker: !p.excludeFromSmartPicker }),
      });
      await loadProviders();
      toast.success(p.excludeFromSmartPicker ? "Provider can be smart-picked again" : "Provider excluded from Smart Provider Picker");
    } catch {
      toast.error("Failed to update provider");
    }
  }

  async function deleteProvider(id: string) {
    setDeleting(id);
    try {
      const res = await fetch(`/api/providers/${id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json() as { error: string };
        toast.error(data.error);
        return;
      }
      await loadProviders();
      toast.success("Provider deleted");
      if (editingId === id) setEditingId(null);
    } catch {
      toast.error("Failed to delete provider");
    } finally {
      setDeleting(null);
    }
  }

  async function saveProvider() {
    const isSubscriptionForm = form.type === "cli" || form.type === "codex-cli";
    const maxUsage = parseUsageCapField(form.maxUsagePercent);
    if (isSubscriptionForm && maxUsage === null) {
      toast.error("Max usage must be a whole number from 1 to 100");
      return;
    }
    const customPricing = rowsToPricing(form.customPrices);
    if (!customPricing.ok) {
      toast.error(customPricing.error);
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        type: form.type,
        apiKey: (form.type === "api" || form.type === "openai" || form.type === "claude-pki")
          ? (form.apiKeyEditing || !form.apiKeyConfigured ? (form.apiKey.trim() || null) : "***")
          : null,
        baseUrl: (form.type === "api" || form.type === "openai" || form.type === "claude-pki") ? (form.baseUrl.trim() || null) : null,
        model: form.model.trim() || null,
        proxyUrl: form.type === "claude-pki" ? (form.proxyUrl.trim() || null) : null,
        // Only subscription CLIs report usage, so the cap is only editable (and sent) for them.
        ...(isSubscriptionForm ? { maxUsagePercent: maxUsage } : {}),
        customPricing: customPricing.pricing,
        // Untouched = keep what's stored (null keeps following the built-in suggestion).
        ...(form.tierModelsTouched || editingId === "new" ? { tierModels: form.tierModels } : {}),
      };

      if (editingId === "new") {
        const res = await fetch("/api/providers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const data = await res.json() as { error: string };
          toast.error(data.error);
          return;
        }
        const newProvider = await res.json() as AIProvider;
        await loadProviders();
        if (form.type === "cli" || form.type === "codex-cli") {
          // For CLI providers, immediately enter edit mode so credentials can be entered
          setForm(providerToForm(newProvider));
          setEditingId(newProvider.id);
          toast.success(form.type === "codex-cli" ? "Provider added, paste ~/.codex/auth.json below" : "Provider added, paste your credentials below");
        } else if (form.type === "claude-pki") {
          // For claude-pki providers, immediately enter edit mode so the .p12 cert can be uploaded
          setForm(providerToForm(newProvider));
          setEditingId(newProvider.id);
          toast.success("Provider added, upload your client certificate below");
        } else {
          setEditingId(null);
          toast.success("Provider added");
        }
        return;
      } else if (editingId) {
        const res = await fetch(`/api/providers/${editingId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const data = await res.json() as { error: string };
          toast.error(data.error);
          return;
        }
        toast.success("Provider updated");
      }

      await loadProviders();
      setEditingId(null);
    } catch {
      toast.error("Failed to save provider");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return <div className="h-32 bg-muted rounded animate-pulse" />;
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Provider list */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle id="ai-providers" className="text-base scroll-mt-24">AI Providers</CardTitle>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Link href={PROVIDER_HEALTH_HREF} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-muted hover:text-foreground">
              <Stethoscope className="size-4" aria-hidden="true" />
              Health
            </Link>
            {editingId !== "new" && (
              <Button size="sm" onClick={startNew}>Add Provider</Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-col gap-1 pb-1">
            <p className="text-sm text-muted-foreground">
              The <span className="font-medium text-foreground">default</span> provider is used for all new tasks unless a specific provider is selected. One provider must always be set as the default.
              {smartPickerEnabled && " While Smart Provider Picker is enabled, it chooses the provider automatically and the default cannot be changed here."}
            </p>
            <p className="text-sm text-muted-foreground">
              <strong className="text-foreground">Claude CLI</strong>: uses your Claude subscription via the installed CLI. Add multiple instances for different accounts by specifying different config directories.
            </p>
            <p className="text-sm text-muted-foreground">
              <strong className="text-foreground">Codex CLI (ChatGPT)</strong>: uses your ChatGPT/OpenAI Codex login through the installed <code>codex</code> CLI. Paste <code>~/.codex/auth.json</code>; no API key is required.
            </p>
            <p className="text-sm text-muted-foreground">
              <strong className="text-foreground">Anthropic API / OpenAI</strong>: calls the API directly with your API key. Each instance can have its own key, model, and endpoint.
            </p>
            <p className="text-sm text-muted-foreground">
              <strong className="text-foreground">Claude (PKI / mTLS)</strong>: for self-hosted Claude-compatible gateways that authenticate with a client certificate instead of (or alongside) an API key. Upload a .p12 bundle, set the endpoint URL, and optionally route through an HTTP proxy.
            </p>
          </div>

          {providers.length === 0 && editingId !== "new" && (
            <p className="text-sm text-muted-foreground">No providers configured. Add one to get started.</p>
          )}

          {editingId === "new" && (
            <div className="rounded-lg border border-border p-4">
              <p className="text-sm font-medium mb-4">New Provider</p>
              <ProviderForm
                form={form}
                onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
                onSave={saveProvider}
                saving={saving}
                isNew
                onCancel={cancelEdit}
              />
            </div>
          )}

          {providers.length > 0 && (
          <CardGrid>
          {providers.map((p) => (
            // An open edit form or sign-in panel needs the full width, so that card spans both columns.
            <div
              key={p.id}
              id={`provider-${p.id}`}
              className={cn("scroll-mt-24", (editingId === p.id || signInFor === p.id) && "lg:col-span-2")}
            >
              {editingId === p.id ? (
                <div className="rounded-lg border border-border p-4">
                  <p className="text-sm font-medium mb-4">Edit {p.name}</p>
                  <ProviderForm
                    form={form}
                    onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
                    onSave={saveProvider}
                    saving={saving}
                    isNew={false}
                    onCancel={cancelEdit}
                    providerId={p.id}
                  />
                </div>
              ) : (
                <div className={`@container h-full rounded-lg border px-3 py-2.5 ${p.isDefault ? "border-primary/50 bg-primary/5" : "border-border"}`}>
                  <div className="flex flex-col gap-2 @lg:flex-row @lg:items-start @lg:justify-between">
                    <div className="flex flex-col gap-1 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium break-all">{p.name}</span>
                        <TypeBadge type={p.type} />
                        {p.isDefault && (
                          <span className="text-xs px-1.5 py-0.5 rounded bg-primary/20 text-primary font-medium">default</span>
                        )}
                        {!p.isEnabled && (
                          <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">disabled</span>
                        )}
                        {p.excludeFromSmartPicker && (
                          <Tooltip label="Smart Provider Picker will never auto-select this provider. It remains usable as the default or when chosen explicitly.">
                            <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">excluded from smart pick</span>
                          </Tooltip>
                        )}
                        {p.type === "cli" && health.get(p.id) && health.get(p.id)!.authStatus !== "ok" && (
                          <Tooltip label={health.get(p.id)!.authError ?? "No credentials stored for this provider"}>
                            <Link href={PROVIDER_HEALTH_HREF} className="text-xs px-1.5 py-0.5 rounded bg-destructive/15 text-destructive font-medium hover:underline">
                              {health.get(p.id)!.authStatus === "missing" ? "not signed in" : "sign-in failing"}
                            </Link>
                          </Tooltip>
                        )}
                        {(p.type === "cli" || p.type === "codex-cli") && (p.maxUsagePercent ?? 100) < 100 && (
                          <Tooltip label={`Tasks won't use this subscription once a usage window reaches ${p.maxUsagePercent}%, keeping ${100 - p.maxUsagePercent}% free for manual use.`}>
                            <span className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">max {p.maxUsagePercent}% usage</span>
                          </Tooltip>
                        )}
                      </div>
                      {p.model && (
                        <span className="text-xs text-muted-foreground font-mono break-all">{p.model}</span>
                      )}
                    </div>
                    {/* Actions - own row below the details on a narrow card, right-aligned beside them on a wide one */}
                    <div className="flex flex-wrap items-center gap-1 -mx-2 @lg:mx-0 @lg:shrink-0 @lg:justify-end @lg:max-w-[50%]">
                      {p.type === "cli" && health.get(p.id) && health.get(p.id)!.authStatus !== "ok" && signInFor !== p.id && (
                        <Button variant="outline" size="sm" onClick={() => setSignInFor(p.id)} className="text-xs h-7 px-2">
                          Sign in
                        </Button>
                      )}
                      {!p.isDefault && (
                        smartPickerEnabled ? (
                          <Tooltip label="Can't set a default while Smart Provider Picker is enabled, disable it below to choose manually">
                            <Button variant="ghost" size="sm" disabled className="text-xs h-7 px-2 opacity-50 cursor-not-allowed">
                              <span className="hidden sm:inline">Set default</span>
                              <span className="sm:hidden">Default</span>
                            </Button>
                          </Tooltip>
                        ) : (
                          <Button variant="ghost" size="sm" onClick={() => setDefault(p.id)} className="text-xs h-7 px-2">
                            <span className="hidden sm:inline">Set default</span>
                            <span className="sm:hidden">Default</span>
                          </Button>
                        )
                      )}
                      <Button variant="ghost" size="sm" onClick={() => toggleEnabled(p)} className="text-xs h-7 px-2">
                        {p.isEnabled ? "Disable" : "Enable"}
                      </Button>
                      <Tooltip
                        label={
                          p.excludeFromSmartPicker
                            ? "Allow the Smart Provider Picker to auto-select this provider again"
                            : "Keep this provider out of the Smart Provider Picker's auto-selection (still usable as the default or when chosen explicitly)"
                        }
                      >
                        <Button variant="ghost" size="sm" onClick={() => toggleSmartPickerExclude(p)} className="text-xs h-7 px-2">
                          <span className="hidden sm:inline">{p.excludeFromSmartPicker ? "Include in Smart Pick" : "Exclude from Smart Pick"}</span>
                          <span className="sm:hidden">{p.excludeFromSmartPicker ? "Include" : "Exclude"}</span>
                        </Button>
                      </Tooltip>
                      <Button variant="ghost" size="sm" onClick={() => startEdit(p)} className="text-xs h-7 px-2">Edit</Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => deleteProvider(p.id)}
                        disabled={deleting === p.id}
                        className="text-destructive hover:text-destructive text-xs h-7 px-2"
                      >
                        {deleting === p.id ? "…" : "Delete"}
                      </Button>
                    </div>
                  </div>
                  {signInFor === p.id && (
                    <div className="mt-3">
                      <ClaudeLoginPanel
                        providerId={p.id}
                        onDone={() => { setSignInFor(null); void loadHealth(); void loadProviders(); }}
                        onCancel={() => setSignInFor(null)}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          </CardGrid>
          )}
          </CardContent>
        </Card>

      <AutoSwitchSettings />
      <SmartProviderSettings onEnabledChange={setSmartPickerEnabled} />
      <SmartModelSettings />
      <ContextCompactionSettings />
      <RepoMemorySettings />
      <BackgroundGraceSettings />

      <HealthCheckSettings />
      <WorkersSection />
      <MaxOutputTokensSettings />
      <AgentDelegationSettings />
      <GlobalAgentInstructions />
      <AssistantModelSettings />
      <DefaultEffortSettings />
    </div>
  );
}
