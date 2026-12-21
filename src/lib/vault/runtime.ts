/**
 * Worker half of the secrets vault (docs/design/secrets-vault.md §7): at run start,
 * prepareVaultSecrets() resolves the task's grants, applies approval decisions (and per-use
 * approvals), decrypts the values, returns them as an env overlay for the agent's process,
 * registers them with the task's log redactor and writes the access log. redactTaskLog() is
 * what the worker's log() runs every line through.
 */
import { prisma } from "@/lib/db";
import { parsePayload } from "@/lib/approval-rules";
import { createRedactor, redactKnownSecrets, type Redactor } from "./redact";
import { readSecretValue, recordVaultAccess, VAULT_KEY_ENV_VARS, type AccessEntry } from "./store";
import {
  buildVaultPrompt,
  describeInjection,
  planInjection,
  resolveTaskGrants,
  vaultSecretRuleId,
  type GrantRowLike,
  type InjectionPlanEntry,
  type PromptSecret,
  type SecretRowLike,
} from "./vault";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

// ---------------------------------------------------------------------------------------
// Per-run redactors
// ---------------------------------------------------------------------------------------

const runRedactors = new Map<string, Redactor>();
const valueOnly = new Map<string, Redactor>();
const releaseTimers = new Map<string, NodeJS.Timeout>();
/** How long a finished run's redactor is kept (post-run commit/push lines are logged after it). */
const RELEASE_DELAY_MS = 15 * 60_000;

/**
 * Scrubs a log line of the task's injected secret values (and their encodings) and of
 * well-known token shapes. Safe for every line, with or without a vault run.
 */
export function redactTaskLog(taskId: string, text: string): string {
  const r = runRedactors.get(taskId);
  return r ? r.redact(text) : redactKnownSecrets(text);
}

/** Scrubs only the task's injected secret values — for text that isn't a log (the prompt). */
export function redactTaskValues(taskId: string, text: string): string {
  const r = valueOnly.get(taskId);
  if (!r || r.size === 0 || !text) return text;
  return r.redact(text);
}

function registerRun(taskId: string, values: { name: string; value: string }[]): void {
  const timer = releaseTimers.get(taskId);
  if (timer) clearTimeout(timer);
  releaseTimers.delete(taskId);
  if (values.length === 0) {
    runRedactors.delete(taskId);
    valueOnly.delete(taskId);
    return;
  }
  const full = createRedactor();
  const plain = createRedactor({ patterns: false });
  for (const v of values) {
    full.add(v.name, v.value);
    plain.add(v.name, v.value);
  }
  runRedactors.set(taskId, full);
  valueOnly.set(taskId, plain);
}

/** Forgets a run's secret values after a grace period (lines logged right after the run). */
export function releaseVaultRun(taskId: string, delayMs = RELEASE_DELAY_MS): void {
  if (!runRedactors.has(taskId)) return;
  const prev = releaseTimers.get(taskId);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    runRedactors.delete(taskId);
    valueOnly.delete(taskId);
    releaseTimers.delete(taskId);
  }, delayMs);
  t.unref?.();
  releaseTimers.set(taskId, t);
}

// ---------------------------------------------------------------------------------------
// Preparing a run
// ---------------------------------------------------------------------------------------

export interface VaultTask {
  id: string;
  title: string;
  agentId?: string | null;
  recurringTemplateId?: string | null;
}

export interface PreparedVault {
  /** Env vars to set on the agent's process. */
  env: Record<string, string>;
  /** Env vars to strip from what the agent inherits (key material). */
  unset: string[];
  promptSection: string;
  /** One system log line, or "" when nothing is granted. */
  summary: string;
  injected: string[];
}

type SecretWithGrant = { secret: SecretRowLike; grant: GrantRowLike };

/** Approved, not yet used `use_secret` requests of this task naming `ruleId`. */
function freshApproval(requests: { id: string; action: string; status: string; consumedAt: Date | null; payload: string }[], ruleId: string) {
  return requests.find(
    (r) => r.action === "use_secret" && r.status === "approved" && !r.consumedAt && (parsePayload<{ secrets?: { id: string }[] }>(r.payload).secrets ?? []).some((s) => s.id === ruleId),
  );
}

async function loadGrants(task: VaultTask, db: Db): Promise<SecretWithGrant[]> {
  const or: Record<string, unknown>[] = [{ taskId: task.id }];
  if (task.recurringTemplateId) or.push({ taskId: task.recurringTemplateId });
  if (task.agentId) or.push({ agentId: task.agentId });
  const grants: (GrantRowLike & { secret: SecretRowLike })[] = await db.vaultGrant.findMany({ where: { OR: or }, include: { secret: true } });
  return grants.map((g) => ({ secret: g.secret, grant: g }));
}

/**
 * Resolves, approves, decrypts and audits the task's granted secrets. `denied` = approval-rule
 * secret ids the user rejected (from preRunApprovalGate()). Never throws for one bad secret:
 * it's left out, logged and audited.
 */
export async function prepareVaultSecrets(task: VaultTask, denied: Set<string>, db: Db = prisma): Promise<PreparedVault> {
  const out: PreparedVault = { env: {}, unset: [...VAULT_KEY_ENV_VARS], promptSection: "", summary: "", injected: [] };
  const resolved = resolveTaskGrants(await loadGrants(task, db), task);
  if (resolved.length === 0) {
    registerRun(task.id, []);
    return out;
  }

  const plan: InjectionPlanEntry[] = planInjection(resolved, denied);
  const needsPerUse = plan.some((p) => p.decision.kind === "inject" && p.resolved.secret.requireApproval);
  const requests = needsPerUse
    ? await db.approvalRequest.findMany({ where: { taskId: task.id, action: "use_secret", status: "approved", consumedAt: null } })
    : [];

  const audit: AccessEntry[] = [];
  const values: { name: string; value: string }[] = [];
  const consume = new Set<string>();
  const promptSecrets: PromptSecret[] = [];
  const base = { taskId: task.id, taskTitle: task.title, agentId: task.agentId ?? null, actor: "worker" };

  for (const entry of plan) {
    const s = entry.resolved.secret;
    const d = entry.decision;
    const auditBase = { ...base, secretId: s.id, secretName: s.name, action: "inject" };
    if (d.kind === "skip") {
      audit.push({ ...auditBase, outcome: d.outcome, detail: d.reason });
      promptSecrets.push({ name: s.name, kind: s.kind, description: s.description, envVar: entry.resolved.envVar, origin: s.origin, available: false, note: d.reason });
      continue;
    }
    let approvalId: string | null = null;
    if (s.requireApproval) {
      const grant = freshApproval(requests, vaultSecretRuleId(s.name));
      if (!grant) {
        // The pre-run gate asks for it; this is the backstop for runs that skip the gate.
        entry.decision = { kind: "skip", outcome: "denied", reason: "it needs approval before each use and none was given for this run" };
        audit.push({ ...auditBase, outcome: "denied", detail: "no per-use approval for this run" });
        promptSecrets.push({ name: s.name, kind: s.kind, description: s.description, envVar: d.envVar, available: false, note: "needs approval before each use" });
        continue;
      }
      approvalId = grant.id;
      consume.add(grant.id);
    }
    let value: string;
    try {
      value = readSecretValue(s);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entry.decision = { kind: "skip", outcome: "no_value", reason: `it couldn't be read: ${msg}` };
      audit.push({ ...auditBase, outcome: err instanceof Error && err.name === "VaultDecryptError" ? "decrypt_failed" : "missing", detail: msg, approvalRequestId: approvalId });
      promptSecrets.push({ name: s.name, kind: s.kind, description: s.description, envVar: d.envVar, available: false, note: "couldn't be read" });
      continue;
    }
    out.env[d.envVar] = value;
    values.push({ name: s.name, value });
    out.injected.push(s.name);
    audit.push({ ...auditBase, outcome: "injected", detail: `as $${d.envVar} (${entry.resolved.via} grant)`, approvalRequestId: approvalId });
    promptSecrets.push({ name: s.name, kind: s.kind, description: s.description, envVar: d.envVar, available: true });
  }

  // Register before the agent starts, so its very first line is scrubbed.
  registerRun(task.id, values);
  out.promptSection = buildVaultPrompt(promptSecrets);
  out.summary = describeInjection(plan);

  if (consume.size > 0) {
    await db.approvalRequest.updateMany({ where: { id: { in: [...consume] }, consumedAt: null }, data: { consumedAt: new Date() } });
  }
  if (out.injected.length > 0) {
    await db.vaultSecret.updateMany({ where: { name: { in: out.injected } }, data: { lastUsedAt: new Date() } });
  }
  await recordVaultAccess(audit, db);
  return out;
}

/** The vault secrets a task would get, for the approval gate (`listTaskSecrets()`). */
export async function listTaskVaultSecrets(task: VaultTask, db: Db = prisma): Promise<{ id: string; label: string; askEveryUse: boolean }[]> {
  return resolveTaskGrants(await loadGrants(task, db), task)
    .filter((r) => r.envVar)
    .map((r) => ({ id: vaultSecretRuleId(r.secret.name), label: `${r.secret.name} (vault secret, $${r.envVar})`, askEveryUse: r.secret.requireApproval }));
}
