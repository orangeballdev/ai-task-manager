/**
 * DB half of the secrets vault (docs/design/secrets-vault.md): the key ring, secret CRUD,
 * grants and the access log. Shared by the REST routes (/api/vault/*) and the worker
 * (runtime.ts). Every mutation of vault rows goes through here. Values are never returned —
 * only readSecretValue(), used by the worker at injection time, decrypts one.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { prisma, getDbPath } from "@/lib/db";
import { createKeyRing, deriveVaultKey, openSecretValue, parsePreviousKeys, rewrapSecret, sealSecretValue, VaultDecryptError, type KeyProvider } from "./crypto";
import {
  parseGrantInput,
  parseSecretCreate,
  parseSecretPatch,
  secretHint,
  toPublicSecret,
  type GrantRowLike,
  type PublicSecret,
  type SecretRowLike,
} from "./vault";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type VaultResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

const fail = (status: number, code: string, message: string) => ({ ok: false as const, status, code, message });

// ---------------------------------------------------------------------------------------
// Key ring
// ---------------------------------------------------------------------------------------

export const VAULT_KEY_ENV = "SECRETS_MASTER_KEY";
export const VAULT_KEY_ID_ENV = "SECRETS_MASTER_KEY_ID";
export const VAULT_PREVIOUS_KEYS_ENV = "SECRETS_PREVIOUS_KEYS";
/** Env vars that hold key material: always stripped from agents' environments. */
export const VAULT_KEY_ENV_VARS = [VAULT_KEY_ENV, VAULT_KEY_ID_ENV, VAULT_PREVIOUS_KEYS_ENV, "CONNECTORS_ENCRYPTION_KEY"];

let cachedRing: KeyProvider | null = null;
let cachedSource: "env" | "file" | null = null;

export function vaultKeyFile(): string {
  return path.join(path.dirname(getDbPath()), "vault.key");
}

/**
 * The KEK ring: SECRETS_MASTER_KEY (id SECRETS_MASTER_KEY_ID, default "env-1") plus
 * SECRETS_PREVIOUS_KEYS for rotation; when unset, a random key kept in `vault.key` beside the
 * database (created on first use, 0600) — shared by the app and the worker.
 */
export function loadVaultKeys(): KeyProvider {
  if (cachedRing) return cachedRing;
  const previous = parsePreviousKeys(process.env[VAULT_PREVIOUS_KEYS_ENV]);
  const fromEnv = process.env[VAULT_KEY_ENV]?.trim();
  if (fromEnv) {
    const id = process.env[VAULT_KEY_ID_ENV]?.trim() || "env-1";
    cachedSource = "env";
    return (cachedRing = createKeyRing({ id, key: deriveVaultKey(fromEnv) }, previous));
  }
  const file = vaultKeyFile();
  let material: string | null = null;
  try {
    material = fs.readFileSync(file, "utf8").trim() || null;
  } catch {
    material = null;
  }
  if (!material) {
    const fresh = crypto.randomBytes(32).toString("hex");
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // wx: if the other process created it first, read theirs instead.
      fs.writeFileSync(file, `${fresh}\n`, { mode: 0o600, flag: "wx" });
      material = fresh;
    } catch {
      material = fs.readFileSync(file, "utf8").trim();
    }
  }
  cachedSource = "file";
  return (cachedRing = createKeyRing({ id: "file-1", key: deriveVaultKey(material) }, previous));
}

/** Where the KEK comes from — the settings page warns about "file". */
export function vaultKeySource(): "env" | "file" {
  if (process.env[VAULT_KEY_ENV]?.trim()) return "env";
  loadVaultKeys();
  return cachedSource ?? "file";
}

/** Test hook. */
export function resetVaultKeyCache(): void {
  cachedRing = null;
  cachedSource = null;
}

// ---------------------------------------------------------------------------------------
// Access log
// ---------------------------------------------------------------------------------------

export interface AccessEntry {
  secretId?: string | null;
  secretName: string;
  taskId?: string | null;
  taskTitle?: string | null;
  agentId?: string | null;
  action: string;
  outcome: string;
  detail?: string | null;
  approvalRequestId?: string | null;
  actor?: string | null;
}

export async function recordVaultAccess(entries: AccessEntry | AccessEntry[], db: Db = prisma): Promise<void> {
  const list = Array.isArray(entries) ? entries : [entries];
  for (const e of list) {
    await db.vaultAccess.create({
      data: {
        secretId: e.secretId ?? null,
        secretName: e.secretName.slice(0, 100),
        taskId: e.taskId ?? null,
        taskTitle: e.taskTitle ? e.taskTitle.slice(0, 300) : null,
        agentId: e.agentId ?? null,
        action: e.action,
        outcome: e.outcome,
        detail: e.detail ? e.detail.slice(0, 1000) : null,
        approvalRequestId: e.approvalRequestId ?? null,
        actor: e.actor ?? null,
      },
    });
  }
}

export interface PublicVaultAccess {
  id: string;
  secretId: string | null;
  secretName: string;
  taskId: string | null;
  taskTitle: string | null;
  agentId: string | null;
  action: string;
  outcome: string;
  detail: string | null;
  actor: string | null;
  createdAt: string;
}

export async function listVaultAccess(filter: { secretId?: string; taskId?: string; limit?: number } = {}, db: Db = prisma): Promise<PublicVaultAccess[]> {
  const where: Record<string, unknown> = {};
  if (filter.secretId) where.secretId = filter.secretId;
  if (filter.taskId) where.taskId = filter.taskId;
  const rows = await db.vaultAccess.findMany({ where, orderBy: { createdAt: "desc" }, take: Math.min(Math.max(filter.limit ?? 100, 1), 500) });
  return rows.map((r: PublicVaultAccess & { createdAt: Date; approvalRequestId?: string | null }) => ({
    id: r.id,
    secretId: r.secretId,
    secretName: r.secretName,
    taskId: r.taskId,
    taskTitle: r.taskTitle,
    agentId: r.agentId,
    action: r.action,
    outcome: r.outcome,
    detail: r.detail,
    actor: r.actor,
    createdAt: new Date(r.createdAt).toISOString(),
  }));
}

// ---------------------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------------------

type SecretRow = SecretRowLike & { ownerUserId: string | null };

async function grantLabels(grants: GrantRowLike[], db: Db): Promise<Map<string, string>> {
  const taskIds = [...new Set(grants.map((g) => g.taskId).filter(Boolean))] as string[];
  const agentIds = [...new Set(grants.map((g) => g.agentId).filter(Boolean))] as string[];
  const [tasks, agents] = await Promise.all([
    taskIds.length ? db.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, title: true } }) : [],
    agentIds.length ? db.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, name: true } }) : [],
  ]);
  const out = new Map<string, string>();
  for (const t of tasks as { id: string; title: string }[]) out.set(`task:${t.id}`, t.title);
  for (const a of agents as { id: string; name: string }[]) out.set(`agent:${a.id}`, a.name);
  return out;
}

async function toPublic(rows: (SecretRow & { grants?: GrantRowLike[] })[], db: Db): Promise<PublicSecret[]> {
  const all = rows.flatMap((r) => r.grants ?? []);
  const labels = await grantLabels(all, db);
  return rows.map((r) =>
    toPublicSecret(
      r,
      (r.grants ?? []).map((g) => ({ ...g, label: labels.get(g.scope === "agent" ? `agent:${g.agentId}` : `task:${g.taskId}`) ?? null })),
    ),
  );
}

export async function listVaultSecrets(db: Db = prisma): Promise<PublicSecret[]> {
  const rows = await db.vaultSecret.findMany({ orderBy: { name: "asc" }, include: { grants: { orderBy: { createdAt: "asc" } } } });
  return toPublic(rows, db);
}

export async function getVaultSecret(id: string, db: Db = prisma): Promise<VaultResult<PublicSecret>> {
  const row = await db.vaultSecret.findFirst({ where: { OR: [{ id }, { name: id }] }, include: { grants: { orderBy: { createdAt: "asc" } } } });
  if (!row) return fail(404, "NOT_FOUND", "No such secret.");
  return { ok: true, value: (await toPublic([row], db))[0] };
}

function actorLabel(actor: { userId: string | null; via?: string }): string {
  return [actor.via, actor.userId].filter(Boolean).join(" · ") || "user";
}

export async function createVaultSecret(body: unknown, actor: { userId: string | null; via?: string }, db: Db = prisma): Promise<VaultResult<PublicSecret>> {
  const parsed = parseSecretCreate(body);
  if (!parsed.ok) return fail(400, "INVALID", parsed.error);
  const input = parsed.value;
  if (await db.vaultSecret.findUnique({ where: { name: input.name } })) return fail(409, "NAME_TAKEN", `A secret named "${input.name}" already exists.`);
  // The id is chosen here so the value can be bound to it (AAD) before the row exists.
  const id = `vs_${crypto.randomBytes(12).toString("hex")}`;
  const sealed = sealSecretValue(id, input.value, loadVaultKeys());
  const row = await db.vaultSecret.create({
    data: {
      id,
      name: input.name,
      kind: input.kind,
      description: input.description,
      envVar: input.envVar,
      origin: input.origin,
      username: input.username,
      backend: "builtin",
      ciphertext: sealed.ciphertext,
      wrappedKey: sealed.wrappedKey,
      keyId: sealed.keyId,
      hint: secretHint(input.value),
      requireApproval: input.requireApproval,
      ownerUserId: actor.userId,
      createdByUserId: actor.userId,
    },
    include: { grants: true },
  });
  await recordVaultAccess({ secretId: id, secretName: input.name, action: "create", outcome: "ok", actor: actorLabel(actor) }, db);
  return { ok: true, value: (await toPublic([row], db))[0] };
}

export async function updateVaultSecret(id: string, body: unknown, actor: { userId: string | null; via?: string }, db: Db = prisma): Promise<VaultResult<PublicSecret>> {
  const row = await db.vaultSecret.findUnique({ where: { id } });
  if (!row) return fail(404, "NOT_FOUND", "No such secret.");
  const parsed = parseSecretPatch(body, row);
  if (!parsed.ok) return fail(400, "INVALID", parsed.error);
  const { value, ...rest } = parsed.value;
  const data: Record<string, unknown> = { ...rest };
  if (value !== undefined) {
    if (row.backend !== "builtin") return fail(400, "READ_ONLY_BACKEND", "This secret lives in an external vault — change it there.");
    const sealed = sealSecretValue(row.id, value, loadVaultKeys());
    Object.assign(data, { ciphertext: sealed.ciphertext, wrappedKey: sealed.wrappedKey, keyId: sealed.keyId, hint: secretHint(value) });
  }
  const updated = await db.vaultSecret.update({ where: { id }, data, include: { grants: { orderBy: { createdAt: "asc" } } } });
  const changed = Object.keys(rest).concat(value !== undefined ? ["value"] : []);
  await recordVaultAccess({ secretId: id, secretName: row.name, action: "update", outcome: "ok", detail: changed.length ? `changed ${changed.join(", ")}` : "no changes", actor: actorLabel(actor) }, db);
  return { ok: true, value: (await toPublic([updated], db))[0] };
}

export async function deleteVaultSecret(id: string, actor: { userId: string | null; via?: string }, db: Db = prisma): Promise<VaultResult<{ id: string }>> {
  const row = await db.vaultSecret.findUnique({ where: { id } });
  if (!row) return fail(404, "NOT_FOUND", "No such secret.");
  await db.vaultSecret.delete({ where: { id } });
  await recordVaultAccess({ secretId: id, secretName: row.name, action: "delete", outcome: "ok", actor: actorLabel(actor) }, db);
  return { ok: true, value: { id } };
}

// ---------------------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------------------

export async function addVaultGrant(secretId: string, body: unknown, actor: { userId: string | null; via?: string }, db: Db = prisma): Promise<VaultResult<PublicSecret>> {
  const secret = await db.vaultSecret.findUnique({ where: { id: secretId } });
  if (!secret) return fail(404, "NOT_FOUND", "No such secret.");
  const parsed = parseGrantInput(body, secret);
  if (!parsed.ok) return fail(400, "INVALID", parsed.error);
  const g = parsed.value;
  let label = "";
  if (g.scope === "task") {
    const task = await db.task.findUnique({ where: { id: g.taskId }, select: { id: true, title: true } });
    if (!task) return fail(404, "TASK_NOT_FOUND", "No such task.");
    label = `task “${task.title}”`;
  } else {
    const agent = await db.agent.findUnique({ where: { id: g.agentId }, select: { id: true, name: true } });
    if (!agent) return fail(404, "AGENT_NOT_FOUND", "No such agent.");
    label = `agent “${agent.name}”`;
  }
  const existing = await db.vaultGrant.findFirst({ where: { secretId, scope: g.scope, taskId: g.taskId, agentId: g.agentId } });
  if (existing) {
    await db.vaultGrant.update({ where: { id: existing.id }, data: { envVar: g.envVar } });
  } else {
    await db.vaultGrant.create({ data: { secretId, scope: g.scope, taskId: g.taskId, agentId: g.agentId, envVar: g.envVar, createdByUserId: actor.userId } });
  }
  await recordVaultAccess({ secretId, secretName: secret.name, taskId: g.taskId, agentId: g.agentId, action: "grant", outcome: "ok", detail: `granted to ${label}${g.envVar ? ` as $${g.envVar}` : ""}`, actor: actorLabel(actor) }, db);
  return getVaultSecret(secretId, db);
}

export async function removeVaultGrant(secretId: string, grantId: string, actor: { userId: string | null; via?: string }, db: Db = prisma): Promise<VaultResult<PublicSecret>> {
  const grant = await db.vaultGrant.findFirst({ where: { id: grantId, secretId }, include: { secret: true } });
  if (!grant) return fail(404, "NOT_FOUND", "No such grant.");
  await db.vaultGrant.delete({ where: { id: grantId } });
  await recordVaultAccess({ secretId, secretName: grant.secret.name, taskId: grant.taskId, agentId: grant.agentId, action: "revoke", outcome: "ok", detail: `revoked ${grant.scope} grant`, actor: actorLabel(actor) }, db);
  return getVaultSecret(secretId, db);
}

/** Grants a task by secret name (POST /api/tasks `secrets`). Unknown names are returned. */
export async function grantSecretsToTask(taskId: string, names: string[], actor: { userId: string | null; via?: string }, db: Db = prisma): Promise<{ granted: string[]; unknown: string[] }> {
  const granted: string[] = [];
  const unknown: string[] = [];
  for (const name of [...new Set(names)]) {
    const secret = await db.vaultSecret.findUnique({ where: { name } });
    if (!secret) {
      unknown.push(name);
      continue;
    }
    const r = await addVaultGrant(secret.id, { scope: "task", taskId }, actor, db);
    if (r.ok) granted.push(name);
    else unknown.push(name);
  }
  return { granted, unknown };
}

// ---------------------------------------------------------------------------------------
// Reading values (worker only)
// ---------------------------------------------------------------------------------------

export class VaultBackendUnavailableError extends Error {
  constructor(backend: string) {
    super(`The ${backend} backend isn't supported yet (docs/design/secrets-vault.md §6.3).`);
    this.name = "VaultBackendUnavailableError";
  }
}

/** Decrypts a secret's value. Only the worker calls this, at injection time. */
export function readSecretValue(row: Pick<SecretRowLike, "id" | "backend" | "ciphertext" | "wrappedKey">, keys: KeyProvider = loadVaultKeys()): string {
  if (row.backend !== "builtin") throw new VaultBackendUnavailableError(row.backend);
  if (!row.ciphertext || !row.wrappedKey) throw new VaultDecryptError("No value is stored for this secret.");
  return openSecretValue(row.id, { ciphertext: row.ciphertext, wrappedKey: row.wrappedKey }, keys);
}

/** Re-wraps every built-in secret's data key under the current KEK. Returns how many changed. */
export async function rewrapAllSecrets(db: Db = prisma): Promise<{ rewrapped: number; failed: string[] }> {
  const keys = loadVaultKeys();
  const rows = await db.vaultSecret.findMany({ where: { backend: "builtin", wrappedKey: { not: null } }, select: { id: true, name: true, wrappedKey: true } });
  let rewrapped = 0;
  const failed: string[] = [];
  for (const r of rows as { id: string; name: string; wrappedKey: string }[]) {
    if (keys.isCurrent(r.wrappedKey)) continue;
    try {
      const next = rewrapSecret(r.id, r.wrappedKey, keys);
      await db.vaultSecret.update({ where: { id: r.id }, data: next });
      rewrapped++;
    } catch {
      failed.push(r.name);
    }
  }
  return { rewrapped, failed };
}
