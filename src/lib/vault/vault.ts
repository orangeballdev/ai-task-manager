/**
 * Pure half of the secrets vault (docs/design/secrets-vault.md): secret kinds and validation,
 * the public (value-free) shape, which grants apply to a task, the injection plan and the
 * prompt section. DB/crypto I/O is in store.ts; the worker half in runtime.ts.
 * Client-safe (no node imports); unit-tested in vault.test.ts.
 */

export const SECRET_KINDS = ["api_key", "generic", "login"] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];

export const SECRET_KIND_META: Record<SecretKind, { label: string; description: string; injectable: boolean }> = {
  api_key: { label: "API key / token", description: "A token for an API or CLI. Handed to granted runs as an environment variable.", injectable: true },
  generic: { label: "Other value", description: "Any single secret value (a webhook signing secret, a database URL). Handed to granted runs as an environment variable.", injectable: true },
  login: {
    label: "Website login",
    description: "A username and password for a site. Never handed to the agent: only the browser tool may fill it in (coming soon).",
    injectable: false,
  },
};

export const SECRET_BACKENDS = ["builtin", "onepassword", "bitwarden"] as const;
export type SecretBackend = (typeof SECRET_BACKENDS)[number];

export const GRANT_SCOPES = ["task", "agent"] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];

export const SECRET_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
export const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{0,99}$/;
export const SECRET_VALUE_MAX = 16_384;
export const SECRET_DESCRIPTION_MAX = 500;
/** Shorter values can't be redacted reliably (see redact.ts), so they aren't stored. */
export const SECRET_VALUE_MIN = 8;

/**
 * Env vars a secret may never be injected as: they'd change how the agent, its shell or the
 * app behaves (PATH, LD_PRELOAD, NODE_OPTIONS), or override credentials the worker sets itself.
 */
const RESERVED_ENV_EXACT = new Set([
  "PATH", "HOME", "USER", "SHELL", "PWD", "TMPDIR", "TERM", "LANG",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONSTARTUP",
  "BASH_ENV", "ENV", "PROMPT_COMMAND", "IFS",
  "GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "GIT_ASKPASS", "SSH_AUTH_SOCK",
  "DATABASE_URL", "SECRETS_MASTER_KEY", "SECRETS_PREVIOUS_KEYS", "SECRETS_MASTER_KEY_ID", "CONNECTORS_ENCRYPTION_KEY",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
]);
const RESERVED_ENV_PREFIXES = ["ANTHROPIC_", "CLAUDE_", "CODEX_", "OPENAI_BASE", "OTEL_", "GIT_", "NPM_CONFIG_", "PLAYWRIGHT_"];

export function isReservedEnvVar(name: string): boolean {
  return RESERVED_ENV_EXACT.has(name) || RESERVED_ENV_PREFIXES.some((p) => name.startsWith(p));
}

/** The approval-rules secret id of a vault secret (matched by `use_secret` rules: `vault:*`). */
export function vaultSecretRuleId(name: string): string {
  return `vault:${name}`;
}

/** `stripe-live` → `STRIPE_LIVE`. */
export function defaultEnvVarFor(name: string): string {
  const v = name.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return /^[0-9]/.test(v) ? `_${v}` : v;
}

/** The last 4 characters, masked — the only part of a value the API ever shows. */
export function secretHint(value: string): string {
  return value.length >= 12 ? `••••${value.slice(-4)}` : "••••";
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface SecretInput {
  name: string;
  kind: SecretKind;
  description: string | null;
  envVar: string | null;
  origin: string | null;
  username: string | null;
  requireApproval: boolean;
  /** Present when a (new) value is being stored. */
  value?: string;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function validateEnvVar(raw: unknown): Result<string | null> {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "envVar must be a string." };
  const v = raw.trim();
  if (!ENV_VAR_RE.test(v)) return { ok: false, error: "The environment variable must be UPPER_SNAKE_CASE (A–Z, 0–9, _), not starting with a digit." };
  if (isReservedEnvVar(v)) return { ok: false, error: `${v} is reserved — the worker or the agent's shell relies on it. Pick another name.` };
  return { ok: true, value: v };
}

function validateOrigin(raw: unknown): Result<string | null> {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "origin must be a string." };
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, error: "The site must be an http(s) URL." };
    return { ok: true, value: u.origin };
  } catch {
    return { ok: false, error: "The site must be a URL such as https://portal.example.com." };
  }
}

function validateValue(raw: unknown): Result<string> {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, error: "A value is required." };
  if (raw.length > SECRET_VALUE_MAX) return { ok: false, error: `The value is longer than ${SECRET_VALUE_MAX} characters.` };
  // Trailing newlines from a copy-paste are never part of a token.
  const v = raw.replace(/[\r\n]+$/, "");
  if (v.length < SECRET_VALUE_MIN) return { ok: false, error: `The value must be at least ${SECRET_VALUE_MIN} characters, so it can be reliably hidden from logs.` };
  return { ok: true, value: v };
}

/** Validates a create body. */
export function parseSecretCreate(body: unknown): Result<SecretInput & { value: string }> {
  if (!body || typeof body !== "object") return { ok: false, error: "Expected a JSON object." };
  const b = body as Record<string, unknown>;
  const name = str(b.name)?.trim().toLowerCase() ?? "";
  if (!SECRET_NAME_RE.test(name)) return { ok: false, error: "The name must be 2–63 characters: lowercase letters, digits, - and _, starting with a letter or digit." };
  const kind = (str(b.kind) ?? "api_key") as SecretKind;
  if (!SECRET_KINDS.includes(kind)) return { ok: false, error: `kind must be one of ${SECRET_KINDS.join(", ")}.` };
  const description = str(b.description)?.trim().slice(0, SECRET_DESCRIPTION_MAX) || null;
  const value = validateValue(b.value);
  if (!value.ok) return value;
  const origin = validateOrigin(b.origin);
  if (!origin.ok) return origin;
  const username = str(b.username)?.trim().slice(0, 200) || null;
  let envVar: string | null = null;
  if (kind === "login") {
    if (!origin.value) return { ok: false, error: "A website login needs the site it's for (origin)." };
    if (!username) return { ok: false, error: "A website login needs a username." };
  } else {
    const e = validateEnvVar(b.envVar === undefined || b.envVar === "" ? defaultEnvVarFor(name) : b.envVar);
    if (!e.ok) return e;
    envVar = e.value;
  }
  return {
    ok: true,
    value: { name, kind, description, envVar, origin: origin.value, username, requireApproval: b.requireApproval === true, value: value.value },
  };
}

export type SecretPatch = Partial<Pick<SecretInput, "description" | "envVar" | "origin" | "username" | "requireApproval" | "value">>;

/** Validates an update body. The name and kind are fixed (grants and rules refer to the name). */
export function parseSecretPatch(body: unknown, current: { kind: string }): Result<SecretPatch> {
  if (!body || typeof body !== "object") return { ok: false, error: "Expected a JSON object." };
  const b = body as Record<string, unknown>;
  if ("name" in b || "kind" in b) return { ok: false, error: "A secret's name and kind can't be changed — create a new one." };
  const out: SecretPatch = {};
  if ("description" in b) out.description = str(b.description)?.trim().slice(0, SECRET_DESCRIPTION_MAX) || null;
  if ("envVar" in b) {
    if (current.kind === "login") return { ok: false, error: "A website login is never injected as an environment variable." };
    const e = validateEnvVar(b.envVar);
    if (!e.ok) return e;
    if (!e.value) return { ok: false, error: "envVar can't be empty." };
    out.envVar = e.value;
  }
  if ("origin" in b) {
    const o = validateOrigin(b.origin);
    if (!o.ok) return o;
    out.origin = o.value;
  }
  if ("username" in b) out.username = str(b.username)?.trim().slice(0, 200) || null;
  if ("requireApproval" in b) {
    if (typeof b.requireApproval !== "boolean") return { ok: false, error: "requireApproval must be true or false." };
    out.requireApproval = b.requireApproval;
  }
  if ("value" in b && b.value !== undefined && b.value !== "") {
    const v = validateValue(b.value);
    if (!v.ok) return v;
    out.value = v.value;
  }
  return { ok: true, value: out };
}

export interface GrantInput {
  scope: GrantScope;
  taskId: string | null;
  agentId: string | null;
  envVar: string | null;
}

export function parseGrantInput(body: unknown, secret: { kind: string }): Result<GrantInput> {
  if (!body || typeof body !== "object") return { ok: false, error: "Expected a JSON object." };
  const b = body as Record<string, unknown>;
  const scope = str(b.scope) as GrantScope;
  if (!GRANT_SCOPES.includes(scope)) return { ok: false, error: `scope must be one of ${GRANT_SCOPES.join(", ")}.` };
  const taskId = scope === "task" ? str(b.taskId)?.trim() || null : null;
  const agentId = scope === "agent" ? str(b.agentId)?.trim() || null : null;
  if (scope === "task" && !taskId) return { ok: false, error: "A task grant needs taskId." };
  if (scope === "agent" && !agentId) return { ok: false, error: "An agent grant needs agentId." };
  let envVar: string | null = null;
  if (b.envVar !== undefined && b.envVar !== null && b.envVar !== "") {
    if (secret.kind === "login") return { ok: false, error: "A website login is never injected as an environment variable." };
    const e = validateEnvVar(b.envVar);
    if (!e.ok) return e;
    envVar = e.value;
  }
  return { ok: true, value: { scope, taskId, agentId, envVar } };
}

// ---------------------------------------------------------------------------------------
// Public shape
// ---------------------------------------------------------------------------------------

export interface SecretRowLike {
  id: string;
  name: string;
  kind: string;
  description: string | null;
  envVar: string | null;
  origin: string | null;
  username: string | null;
  backend: string;
  hint: string | null;
  keyId: string | null;
  requireApproval: boolean;
  lastUsedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  ciphertext?: string | null;
  wrappedKey?: string | null;
  externalRef?: string | null;
}

export interface GrantRowLike {
  id: string;
  secretId: string;
  scope: string;
  taskId: string | null;
  agentId: string | null;
  envVar: string | null;
  createdAt: Date | string;
}

export interface PublicGrant {
  id: string;
  scope: GrantScope;
  taskId: string | null;
  agentId: string | null;
  /** The task title / agent name, for display. */
  label: string | null;
  envVar: string | null;
  createdAt: string;
}

export interface PublicSecret {
  id: string;
  name: string;
  kind: SecretKind;
  description: string | null;
  envVar: string | null;
  origin: string | null;
  username: string | null;
  backend: SecretBackend;
  hint: string | null;
  requireApproval: boolean;
  hasValue: boolean;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
  grants: PublicGrant[];
}

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

/** The API shape of a secret: never the value, ciphertext or wrapped key. */
export function toPublicSecret(row: SecretRowLike, grants: (GrantRowLike & { label?: string | null })[] = []): PublicSecret {
  return {
    id: row.id,
    name: row.name,
    kind: (SECRET_KINDS as readonly string[]).includes(row.kind) ? (row.kind as SecretKind) : "generic",
    description: row.description,
    envVar: row.envVar,
    origin: row.origin,
    username: row.username,
    backend: (SECRET_BACKENDS as readonly string[]).includes(row.backend) ? (row.backend as SecretBackend) : "builtin",
    hint: row.hint,
    requireApproval: row.requireApproval,
    hasValue: Boolean(row.ciphertext && row.wrappedKey) || Boolean(row.externalRef),
    lastUsedAt: iso(row.lastUsedAt),
    createdAt: iso(row.createdAt)!,
    updatedAt: iso(row.updatedAt)!,
    grants: grants.map((g) => ({
      id: g.id,
      scope: g.scope === "agent" ? "agent" : "task",
      taskId: g.taskId,
      agentId: g.agentId,
      label: g.label ?? null,
      envVar: g.envVar,
      createdAt: iso(g.createdAt)!,
    })),
  };
}

// ---------------------------------------------------------------------------------------
// Which grants a run gets
// ---------------------------------------------------------------------------------------

export interface GrantTask {
  id: string;
  /** A recurring instance inherits its template's grants. */
  recurringTemplateId?: string | null;
  agentId?: string | null;
}

/** Whether a grant covers this task: its own, its recurring template's, or its agent's. */
export function grantAppliesToTask(grant: Pick<GrantRowLike, "scope" | "taskId" | "agentId">, task: GrantTask): boolean {
  if (grant.scope === "task") return !!grant.taskId && (grant.taskId === task.id || (!!task.recurringTemplateId && grant.taskId === task.recurringTemplateId));
  if (grant.scope === "agent") return !!grant.agentId && grant.agentId === task.agentId;
  return false;
}

export interface ResolvedSecret<S extends SecretRowLike = SecretRowLike> {
  secret: S;
  /** The env var it's injected as (null for logins). */
  envVar: string | null;
  /** How it was granted: "task", "recurring template", "agent". */
  via: string;
}

/**
 * The secrets a task is granted, one per secret (a task grant wins over an agent grant for the
 * env var name). Sorted by name.
 */
export function resolveTaskGrants<S extends SecretRowLike>(rows: { secret: S; grant: GrantRowLike }[], task: GrantTask): ResolvedSecret<S>[] {
  const rank = (g: GrantRowLike) => (g.scope === "task" && g.taskId === task.id ? 0 : g.scope === "task" ? 1 : 2);
  const best = new Map<string, { secret: S; grant: GrantRowLike }>();
  for (const r of rows) {
    if (!grantAppliesToTask(r.grant, task)) continue;
    const prev = best.get(r.secret.id);
    if (!prev || rank(r.grant) < rank(prev.grant)) best.set(r.secret.id, r);
  }
  return [...best.values()]
    .map(({ secret, grant }) => ({
      secret,
      envVar: secret.kind === "login" ? null : grant.envVar || secret.envVar || defaultEnvVarFor(secret.name),
      via: rank(grant) === 0 ? "task" : rank(grant) === 1 ? "recurring template" : "agent",
    }))
    .sort((a, b) => a.secret.name.localeCompare(b.secret.name));
}

export type InjectionDecision =
  | { kind: "inject"; envVar: string }
  | { kind: "skip"; outcome: "denied" | "not_injectable" | "env_conflict" | "no_value"; reason: string };

export interface InjectionPlanEntry<S extends SecretRowLike = SecretRowLike> {
  resolved: ResolvedSecret<S>;
  decision: InjectionDecision;
}

/**
 * Decides, per granted secret, whether it's injected: not when the approval gate rejected it,
 * when it's a login (browser only), when it has no stored value, or when another secret already
 * took the same env var.
 */
export function planInjection<S extends SecretRowLike>(resolved: ResolvedSecret<S>[], denied: Set<string>): InjectionPlanEntry<S>[] {
  const taken = new Map<string, string>();
  return resolved.map((r) => {
    const ruleId = vaultSecretRuleId(r.secret.name);
    if (denied.has(ruleId)) return { resolved: r, decision: { kind: "skip", outcome: "denied", reason: "access was rejected in an approval" } };
    if (!r.envVar || !SECRET_KIND_META[r.secret.kind as SecretKind]?.injectable) {
      return { resolved: r, decision: { kind: "skip", outcome: "not_injectable", reason: "website logins are only filled in by the browser tool, never handed to the agent" } };
    }
    if (!(r.secret.ciphertext && r.secret.wrappedKey) && !r.secret.externalRef) return { resolved: r, decision: { kind: "skip", outcome: "no_value", reason: "no value is stored" } };
    const other = taken.get(r.envVar);
    if (other) return { resolved: r, decision: { kind: "skip", outcome: "env_conflict", reason: `$${r.envVar} is already used by ${other}` } };
    taken.set(r.envVar, r.secret.name);
    return { resolved: r, decision: { kind: "inject", envVar: r.envVar } };
  });
}

// ---------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------

export interface PromptSecret {
  name: string;
  kind: string;
  description: string | null;
  envVar: string | null;
  origin?: string | null;
  available: boolean;
  note?: string;
}

/**
 * The "## Secrets" prompt section: names, env vars and descriptions — never values.
 */
export function buildVaultPrompt(secrets: PromptSecret[]): string {
  if (secrets.length === 0) return "";
  const lines = secrets.map((s) => {
    const what = s.description ? ` — ${s.description.replace(/\s+/g, " ")}` : "";
    if (s.kind === "login") return `- \`${s.name}\`: login for ${s.origin ?? "a website"} (not usable yet: the browser tool will fill it in for you; never ask for the password)${what}`;
    if (!s.available) return `- \`${s.name}\`: not available in this run (${s.note ?? "unavailable"})${what}`;
    return `- \`${s.name}\`: set as \`$${s.envVar}\`${what}`;
  });
  return [
    "## Secrets",
    "",
    "These stored secrets were granted to this task. Their values are in your environment — you never see them, and must keep it that way:",
    "",
    ...lines,
    "",
    "Rules:",
    "- Use them only through the environment variable (e.g. `curl -H \"Authorization: Bearer $STRIPE_API_KEY\"`, or an SDK that reads the variable). Never write a value literally in a command.",
    "- Never print, echo, log or `env`/`printenv` them, and never write them to files, commits, `output/`, URLs, messages or posts. Logs are scrubbed, but don't rely on that.",
    "- Use each secret only for what this task needs. If one is missing or rejected, say so in your summary instead of looking for another way in.",
  ].join("\n");
}

/** One system log line: what was injected, and what wasn't and why. */
export function describeInjection(plan: InjectionPlanEntry[]): string {
  if (plan.length === 0) return "";
  const injected = plan.filter((p) => p.decision.kind === "inject").map((p) => `${p.resolved.secret.name} as $${(p.decision as { envVar: string }).envVar} (${p.resolved.via})`);
  const skipped = plan
    .filter((p) => p.decision.kind === "skip")
    .map((p) => `${p.resolved.secret.name} — ${(p.decision as { reason: string }).reason}`);
  const parts: string[] = [];
  if (injected.length) parts.push(injected.join(", "));
  if (skipped.length) parts.push(`not injected: ${skipped.join("; ")}`);
  return `Vault — ${parts.join(" · ")}`;
}
