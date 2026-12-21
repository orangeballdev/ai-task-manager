# Design: secrets vault and connectors

Status: **accepted, first part built** (built-in store, grants, env injection, log redaction, audit log, per-use approval). External backends (1Password, Bitwarden), KMS key providers and the browser credential broker are follow-ups, described below.

Related notes: `docs/architecture/agent-environment.md` (connectors, agent tools, MCP servers), `docs/architecture/approval-rules.md` (the `use_secret` gate).

## 1. Problem

Agents increasingly need to act on the user's behalf in other systems: post through the Meta Graph API, read a Stripe dashboard, send a Gmail draft, log in to a supplier portal. Today the app has three separate credential paths, each with its own rules:

| Path | What it holds | Where it lives |
|---|---|---|
| Connectors (`Connector`) | OAuth tokens for Google Calendar, Gmail, Drive, Notion | AES-256-GCM in the DB, used only inside the worker's localhost MCP server |
| Agent tools (`AGENT_TOOLS`) | the GitHub CLI token | a `Setting` row, injected as `GH_TOKEN` |
| MCP servers (`McpServer`) | headers / env / OAuth for external MCP servers | DB, written to a 0600 `--mcp-config` file per run |

Anything else (a Stripe restricted key, an internal API token, a website login) has no home, so users paste it into the task description or the context. That puts the raw value in the prompt, in the model provider's logs, in `TaskLog`, in the task page, in OTel spans and in every follow-up's prompt. This design gives those secrets a home and closes the leaks.

## 2. Goals and non-goals

Goals

1. **Connectors first.** When a service has an official API with OAuth or scoped API keys (Meta Graph API, Stripe, Gmail, GitHub, Slack, Notion), we model it as a *connector*: a first-class object with its own tools, scopes and audit lines, granted to a task. A stored password is the last resort.
2. **Encrypted at rest** with envelope encryption: each secret has its own data key; data keys are wrapped by a key-encryption key (KEK) that comes from the environment (or, later, a KMS). The database alone is never enough to read a secret.
3. **Least privilege grants.** A secret is usable only by the tasks/agents it is granted to. No grant, no value.
4. **Use-time injection.** The value is decrypted in the worker immediately before the run and handed to the process that needs it (an env var of the agent's child process, or a worker-side tool). It is never written to the prompt, the task description/context, the workspace, or the logs.
5. **Redaction everywhere we write agent output.** Every log line the worker stores or exports is scrubbed of the run's granted secret values (and their common encodings) and of well-known token shapes.
6. **Approval and audit.** Optional per-use approval through the existing approval rules engine; an append-only audit row for every access (granted, injected, denied, approval-waited).
7. **Pluggable backends.** The built-in encrypted store is one backend behind an interface; 1Password and Bitwarden are designed for and can be added without touching grants, redaction or audit.

Non-goals (for now)

- Protecting secrets from a malicious agent that *was* granted them. An agent with `STRIPE_KEY` in its env can `curl` with it, and could exfiltrate it if it wanted to. Grants, approvals, scoped keys and connectors (where the token never leaves the worker) are the mitigation; env injection is the explicit trade-off for CLIs and SDKs that need a raw key.
- Multi-tenant isolation between workers on the same host (one install = one trust domain, as today).
- Rotating the upstream credential (we store what the user gives us; rotation reminders are a follow-up).

## 3. Threat model

Assets: the secret values; the KEK.

| # | Threat | Mitigation |
|---|---|---|
| T1 | **Prompt leakage**: the value ends up in the system prompt / task text and so with the model provider, in prompt telemetry and in follow-up prompts. | Values are never interpolated into prompts. The prompt gets only *names* and how to use them ("`$STRIPE_API_KEY` is set"). A granted value pasted into the task description/context (or carried in from earlier logs) is replaced with `[secret:<name>]` in the prompt before the model sees it, and the task log says so (follow-up: warn/refuse at task creation). |
| T2 | **Log leakage**: the agent `echo`s the env var, a CLI prints a request with an `Authorization` header, an error message contains the token. | `TaskLog` writes in the worker go through a per-run redactor seeded with every injected value plus base64 / base64url / URL-encoded / JSON-escaped / hex forms, and a pattern pass for well-known token shapes (`sk-…`, `ghp_…`, `xox…`, `AKIA…`, `Bearer …`, `EAA…` Meta tokens, JWTs, credentials in URLs). Applied before OTel export too (`emitTaskLog`). |
| T3 | **Workspace leakage**: the value is written into the repo and pushed, or into `output/` and saved to Files. | Values are never written to disk by us (env only). Follow-up: a pre-push scan of the outgoing diff for granted values that blocks the push (§9). |
| T4 | **Database theft** (backup, stolen volume, SQL injection). | Envelope encryption with AES-256-GCM; the KEK is not in the DB. Secret rows include an AAD binding (`secret id`) so ciphertext can't be swapped between rows. |
| T5 | **KEK theft**: env leaks to the agent. | The KEK env vars (`SECRETS_MASTER_KEY`, `SECRETS_PREVIOUS_KEYS`, …) are stripped from every agent's environment (the same `unset` list as agent-tool credentials). Production: a KMS (§6.2) so the KEK never sits in the worker's memory at all. |
| T6 | **Over-broad access**: every task can use every secret. | Explicit grants per task, per agent or per recurring template. Subtasks and hand-offs do **not** inherit grants; recurring instances inherit their template's grants (the template is what the user granted). |
| T7 | **Silent use**: the user doesn't know a task used a secret. | `VaultAccess` audit row per access; a `Vault · <name> as $ENV` system log line; the vault page shows last use and the access log. Optional approval per use. |
| T8 | **Read-back through the API/UI/MCP.** | No endpoint returns a value: not REST, not `/api/v1`, not MCP, not the assistant. Responses carry a masked hint (`••••1a2b`) only. Updating a secret replaces the value; there's no "reveal". |
| T9 | **Browser login seen by the model**: the agent drives a browser and needs to type a password. | The browser tool fetches and fills the credential itself (§7.4); the model only refers to the credential by name and never receives the value in a tool result or a screenshot of a password field (fields are `type=password`). |
| T10 | **Prompt injection asks the agent to dump its env.** | Redaction (T2) catches it in our logs; the agent's own outbound actions (posting, emailing) go through connectors and their approval gates. The prompt section tells the agent the values are secret and must never be printed. Residual risk accepted for env-injected secrets (see non-goals). |

Residual risks we accept and document: an agent can still use a granted raw key for something other than intended; short secrets (< 8 chars) aren't value-redacted (too many false positives), so the store refuses them for env injection; a value split across two log lines escapes value matching.

## 4. Concepts

- **Connector**: an integration with an official API, granted to a task by type (`Task.connectors`). The token stays in the worker; the agent uses tools (`gmail_search`, …). *Preferred.* Existing for Google/Notion; new ones (Meta Graph API, Stripe, Slack, GitHub issues) are added as `CONNECTOR_TYPES` entries. Connectors that authenticate with an API key instead of OAuth (Stripe restricted keys) keep the key in the vault and reference it (`authSecretId`, follow-up), so the key is still used worker-side only.
- **Secret** (`VaultSecret`): a stored value with a unique `name` (`stripe-live`, `^[a-z0-9][a-z0-9_-]{1,62}$`), a `kind`, a default env var name and a description. Kinds:
  - `api_key`: a single token, injectable as an env var.
  - `login`: username + password (+ optional TOTP seed, follow-up) for an `origin` (`https://portal.example.com`). **Never** injected as env; only usable by the browser broker (§7.4).
  - `generic`: a single value (a webhook signing secret, a DB URL), injectable as env.
- **Grant** (`VaultGrant`): "this secret may be used by task *X* / agent *Y* / every run of recurring template *Z*", with the env var name to inject it as (defaults to the secret's). A grant is the *only* way a value reaches a run.
- **Access** (`VaultAccess`): one audit row per decision: `injected`, `denied` (rejected by approval, or the secret's kind can't be injected), `awaiting_approval`, `missing` (granted secret deleted / backend unreachable), `decrypt_failed`.

## 5. Data model

```prisma
model VaultSecret {
  id               String   @id @default(cuid())
  name             String   @unique          // slug, how prompts/grants/rules refer to it
  kind             String   @default("api_key") // api_key | generic | login
  description      String?
  envVar           String?                    // default env var (API_KEY style)
  origin           String?                    // login: the site it's for
  username         String?                    // login: not secret, shown in UI
  backend          String   @default("builtin") // builtin | onepassword | bitwarden
  externalRef      String?                    // backend reference (op://vault/item/field)
  ciphertext       String?                    // builtin: AES-256-GCM(value, DEK, aad=id)
  wrappedKey       String?                    // builtin: AES-256-GCM(DEK, KEK)
  keyId            String?                    // which KEK wrapped it (rotation)
  hint             String?                    // last 4 chars, for the UI
  requireApproval  Boolean  @default(false)   // ask before every use
  ownerUserId      String?
  lastUsedAt       DateTime?
  createdAt / updatedAt
  grants           VaultGrant[]
}

model VaultGrant {
  id        String @id @default(cuid())
  secretId  String  (FK cascade)
  scope     String  // task | agent | template
  taskId    String? (FK cascade)   // task, or the recurring template
  agentId   String? (FK cascade)
  envVar    String? // override the secret's default
  createdByUserId String?
  createdAt DateTime
  @@unique([secretId, scope, taskId, agentId])
}

model VaultAccess {           // append-only audit log; no FK, outlives the task/secret
  id, secretId, secretName, taskId, taskTitle, agentId,
  action   String   // inject | browser_fill (follow-up)
  outcome  String   // injected | denied | awaiting_approval | missing | decrypt_failed
  detail   String?  // "as $STRIPE_API_KEY", the rule that denied it
  approvalRequestId String?
  actor    String?  // "worker", or the user/API that changed it
  createdAt DateTime
}
```

Admin actions (create, update value, delete, grant, revoke) also write `VaultAccess` rows (`action` = `create` | `update` | `delete` | `grant` | `revoke`, `outcome` = `ok`), so the log answers both "who used it" and "who changed it".

## 6. Storage

### 6.1 Built-in encrypted store (built)

Envelope encryption, pure module `src/lib/vault/crypto.ts`:

1. Generate a random 256-bit **DEK** per secret version.
2. `ciphertext = v1:<b64(iv | tag | AES-256-GCM(value, DEK, aad = "vault:" + secretId))>`.
3. `wrappedKey = <keyId>:<b64(iv | tag | AES-256-GCM(DEK, KEK, aad = "dek:" + secretId))>`.
4. Store both; the DEK is dropped from memory.

Decrypt reverses it; an auth-tag failure (wrong KEK, tampered or swapped row) raises `VaultDecryptError`, logged as `decrypt_failed` and never as the ciphertext.

**KEK source** (`KeyRing`: `currentKeyId`, `wrap(dek, aad)`, `unwrap(keyId, blob, aad)`):

- `SECRETS_MASTER_KEY` env (any string ≥ 32 chars, or 64 hex chars; hashed to 32 bytes with a domain separator). `SECRETS_MASTER_KEY_ID` names it (default `env-1`). For rotation, `SECRETS_PREVIOUS_KEYS` = `id:key,id:key` keeps old KEKs readable; `rewrapAll()` re-wraps DEKs under the current key (values untouched).
- Fallback when unset: a random key in `vault.key` beside the database (0600), like `connectors.key`. Fine for a single-box install; the vault page warns that the key sits next to the data and recommends setting the env var.

Why envelope rather than encrypting the value with the KEK directly: rotation re-wraps 32-byte keys instead of re-encrypting values; the KMS path (one KMS call per secret, not per byte) uses the same layout; and the KEK never touches values, so a future per-secret backend change is local.

### 6.2 KMS (follow-up)

Key-ring implementations for AWS KMS (`Encrypt`/`Decrypt` of the DEK with a CMK, `keyId` = key ARN), GCP KMS and HashiCorp Vault Transit. Selected by `SECRETS_KMS=aws:arn:…`. The worker caches unwrapped DEKs for the length of one run only.

### 6.3 External backends: 1Password and Bitwarden (designed, follow-up)

Interface (`src/lib/vault/backends.ts`, to add):

```ts
interface VaultBackend {
  id: "builtin" | "onepassword" | "bitwarden";
  /** Resolve the value at use time. Never cached beyond the run. */
  read(secret: VaultSecretRow): Promise<SecretValue>;   // { value } | { username, password, totp? }
  /** Built-in only: store a new value. External backends are read-only from here. */
  write?(secret, value): Promise<{ ciphertext; wrappedKey; keyId; hint }>;
  /** For the settings page: can we reach it, as whom. */
  check(): Promise<{ ok: boolean; message: string }>;
}
```

- **1Password**: a *Service Account* token (`OP_SERVICE_ACCOUNT_TOKEN`, scoped to one vault, read-only) held by the worker, never the agent. A secret row stores `externalRef = op://<vault>/<item>/<field>`; `read()` resolves it with the 1Password SDK (`@1password/sdk`, `client.secrets.resolve(ref)`) or `op read` as a fallback; Connect Server (`OP_CONNECT_HOST` + token) for self-hosted setups. The token is stripped from agents' env. Login items map to `kind=login` with `username`/`password`/`one-time password` fields.
- **Bitwarden**: Bitwarden *Secrets Manager* (machine account access token, `BWS_ACCESS_TOKEN`; `bws secret get <uuid>` or the SDK) for API keys; for logins in a Password Manager vault, the `bw` CLI with `bw serve` on localhost and an unlocked session held by the worker (`BW_SESSION`), `externalRef = <item id>`. Vaultwarden works with the same API.
- Grants, approval, injection, redaction and audit are backend-agnostic: the worker calls `backend.read()` at the same point it decrypts a built-in secret, then everything downstream is identical. The value is registered with the redactor the moment it's read.
- Failure (backend down, item removed): `missing` audit row, the run continues without it and the agent is told it's unavailable, like a denied secret.

## 7. Integration with runs

### 7.1 Env injection (built)

In `runTask()`, right after `prepareAgentTools()`:

1. `prepareVaultSecrets(task, decisions)` loads the grants that apply (task, its recurring template, its agent), skips kinds that can't be injected and secrets the approval gate denied, decrypts each value, and returns an env overlay (`{ STRIPE_API_KEY: "<value>" }`) merged into `agentTools.env.set`. The KEK env vars are added to `agentTools.env.unset`.
2. Each value is registered with the task's redactor *before* the agent starts.
3. A `VaultAccess` row per secret, a `lastUsedAt` bump, and one system log line: `Vault: stripe-live as $STRIPE_API_KEY, sendgrid as $SENDGRID_API_KEY`.
4. The prompt gets a "## Secrets" section listing names, env vars and descriptions only, with the rules: use them from the environment, never print, echo, commit or paste them, never put them in files or URLs you share.

API providers (no CLI) run `executeTool()` bash with the same agent env, so they get the same env.

### 7.2 Approval (built)

Vault secrets join `listTaskSecrets()` as `vault:<name>` ids, so the existing `use_secret` rules cover them (`vault:*`, `vault:stripe-*`), with the usual scope precedence and Inbox flow. A rejected secret is left out of the run (audit `denied`).

`requireApproval` on a secret means *ask on every use*: the pre-run gate asks for it even without a rule, and an approval is good for **one run**: the worker marks the request consumed when it injects the value, so the next run asks again. Ordinary rule-based approvals stay once per task, as today.

### 7.3 Redaction (built)

`src/lib/vault/redact.ts` (pure, heavily tested):

- `createRedactor()` → `{ add(name, value), redact(text) }`. For each value ≥ 8 chars it matches the raw value, base64 / base64url (all three alignments, trimmed of padding), URL-encoded, JSON-string-escaped and hex forms; each is replaced by `[secret:<name>]`. Longest values first so a secret containing another is redacted whole.
- `redactKnownSecrets(text)`: a pattern pass for well-known shapes, applied to every worker log line even when the run has no vault secrets (it catches a pasted GitHub token, too): `Authorization: Bearer|Basic …`, `sk-…`/`sk_live_…`/`rk_live_…` (OpenAI/Anthropic/Stripe), `ghp_/gho_/ghs_/ghu_/github_pat_`, `glpat-`, `xox[abposr]-` (Slack), `AKIA…` (AWS access key id) and `aws_secret_access_key=…`, `AIza…` (Google API key), `ya29.` (Google OAuth), `EAA…` (Meta), JWTs, PEM private-key blocks, credential headers (`X-Api-Key`, `Private-Token`), credentials in URLs and query strings. Deliberately *no* generic `password=` / `token=` assignment rule: agent logs are full of code (`token = getToken()`), and mangling them costs more than it saves. The value-based layer is what protects vault secrets.
- The worker's single `log()` choke point redacts before `taskLog.create` and before `emitTaskLog` (OTel). Run-scoped redactors live in a `Map<taskId, Redactor>`; they're released 15 minutes after the agent finishes (commit/push lines are logged after it) or replaced by the next run.

### 7.4 Browser login (designed, follow-up)

The model must be able to say "log in to the supplier portal" without ever holding the password. Design:

- The worker exposes a `vault_browser_login` tool on its existing localhost connectors MCP server (same per-run bearer token): arguments `{ credential: "<secret name>", usernameSelector?, passwordSelector?, submitSelector? }`. The tool returns only `{ ok, url, title }`.
- The browser is the worker's own Playwright instance in the same MCP server (not the agent's separate `playwright-mcp` process), so the fill happens in-process: `page.fill(passwordSelector, value)` with the value read from the backend at call time. It refuses unless the page's origin equals the secret's `origin` (no phishing a credential onto another site) and the grant covers the task.
- Screenshots/snapshots returned to the model mask `input[type=password]` and any element whose value equals a registered secret; accessibility snapshots render password fields as `••••`.
- Each fill is a `VaultAccess` row (`action=browser_fill`) and can be gated per use exactly like env injection (`requireApproval` → `during_run` request via the connector gate).
- TOTP: the tool can fill a 2FA code computed from a stored seed (`kind=login`, `totpSeed`), same rules.
- Until it ships, `login` secrets can be stored and granted but aren't injected; the prompt says the login exists and isn't usable yet.

## 8. Surfaces

- **Settings → Connectors & Vault** (`/settings/connectors`): a Vault section listing secrets (name, kind, env var, hint, last used, grants), add/replace/delete, per-use approval switch, and the access log. No reveal.
- **Task API**: `secrets` on `POST /api/tasks` (array of secret names) creates task grants (unknown names → 400); task, agent and template grants can also be added on the vault page. A picker on the new-task form is a follow-up.
- **REST (session)**: `GET/POST /api/vault/secrets`, `PATCH/DELETE /api/vault/secrets/[id]`, `POST /api/vault/secrets/[id]/grants`, `DELETE /api/vault/secrets/[id]/grants/[grantId]`, `GET /api/vault/access`. All mutations go through `src/lib/vault/store.ts`.
- **MCP / v1 API** (follow-up): `list_vault_secrets` (names/metadata only), `grant_vault_secret`; never a value. Creating a secret over MCP is deliberately not offered (the value would pass through a model).

## 9. Follow-ups

1. External backends (§6.3): `VaultBackend` interface, 1Password service account / Connect, Bitwarden Secrets Manager and `bw serve`.
2. KMS key rings (§6.2) and a "re-wrap all" button for KEK rotation.
3. The browser credential broker (§7.4), including TOTP.
4. Pre-push scan: refuse to push a diff (or save an `output/` file) that contains a granted value.
5. Warn or refuse at task creation when the description/context contains a stored value (today it's scrubbed from the prompt at run time); offer "move to vault".
6. MCP and `/api/v1` tools for listing and granting (never reading) secrets; a secret picker on the new-task form.
7. More official connectors (Meta Graph API, Stripe, Slack), with API-key connectors referencing a vault secret so the key is only ever used worker-side.
8. Rotation reminders (secret age, upstream expiry where the API reports it).

## 10. Alternatives considered

- **Only connectors, no vault.** Cleanest, but every new service would need code before a user could use it; users would keep pasting keys into prompts in the meantime. The vault is the safe fallback, connectors stay the recommended path.
- **Write secrets to a file in the workspace** (`.env`). Easy for tools to pick up, but the file is inside a Git working tree and in `output/` uploads; one `git add -A` away from being pushed. Env vars of the child process don't touch disk.
- **Proxy every outbound request and add the credential there** (a credential-injecting HTTP proxy). Strongest (the agent never holds the key), but it needs TLS interception or per-service config. That's what connectors are for; revisit for the browser broker.
- **Reuse the connectors' `encryptSecret()` (single key, no envelope).** Works, but rotation would re-encrypt every value and a KMS would need one call per value. Envelope encryption costs little and keeps both options open.
