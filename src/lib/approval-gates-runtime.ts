// Worker half of approval rules (pure rules: src/lib/approval-rules.ts; DB/decisions:
// approval-rules-store.ts + decideApprovalRequest() in task-actions.ts). The gates:
//
//  - preRunApprovalGate(): before a run is claimed — a task estimated over a cost rule's limit,
//    or one that would get stored secrets (connected accounts, MCP server credentials, agent tool
//    tokens) a use_secret rule covers, is parked awaiting_approval. Rejected secrets are left out
//    of the run.
//  - approvalPromptSections(): what the agent is told — which actions it must ask for (and how)
//    and, once, what the user decided.
//  - connectorApprovalGate(): a connector tool that is an action under a rule (Gmail's send) is
//    blocked until an approval grants that exact call; the blocked call becomes a request.
//  - mcpToolGate(): the same for external MCP servers: the relay (src/lib/mcp-relay.ts) asks it
//    about every tool call, and one an external_tool rule covers waits for approval.
//  - collectAgentApprovalRequests(): after a run, `.approval-requests.json` (public posts and
//    external messages the agent prepared) plus any blocked connector calls park the task.
//  - pushApprovalGate(): before the worker pushes to a protected branch it asks; an approved push
//    makes the next run push-only (pushOnlyApproval()).
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import {
  APPROVAL_ACTION_META,
  APPROVAL_REQUESTS_FILE,
  APPROVAL_REQUESTS_PROCESSED_FILE,
  MAX_AGENT_REQUESTS_PER_RUN,
  CONNECTOR_TOOL_ACTIONS,
  actionMayNeedApproval,
  buildApprovalDecisionsPromptSection,
  buildApprovalRulesPromptSection,
  canonicalJson,
  costFingerprint,
  declaredFingerprint,
  estimateTaskCost,
  evaluateRules,
  findGrant,
  parseAgentApprovalRequests,
  parsePayload,
  pushFingerprint,
  pushOnlyGrant,
  ruleAppliesToTask,
  secretDecisions,
  secretsFingerprint,
  toolCallFingerprint,
  type ApprovalAction,
  type ApprovalPhase,
  type RuleConfig,
  type RuleEvaluation,
  type TaskRuleScope,
} from "./approval-rules";
import { loadRulesForTask, taskRuleScope, type ApprovalRequestRow, type ApprovalRuleRow } from "./approval-rules-store";
import { activeConnectors, getConnectorType, serializeConnectors } from "./connectors/registry";
import { resolveToolAccess } from "./agent-tools";
import { loadAgentToolDefaults } from "./agent-tools-runtime";
import { mcpServerCarriesCredentials, providerSupportsMcp } from "./mcp-servers";
import { MAX_CALL_DETAILS_CHARS, describeExternalCall, type RelayGateResult, type RelayToolCall } from "./mcp-relay";
import { AWAITING_APPROVAL_STATUS } from "./team-progress";
import { listTaskVaultSecrets } from "./vault/runtime";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;
type Log = (message: string, level?: "info" | "system" | "error") => Promise<void>;

export interface GateTask {
  id: string;
  title: string;
  workload?: string | null;
  agentId?: string | null;
  costBudget?: number | null;
  connectors?: string | null;
  toolAccess?: string | null;
  /** A recurring instance inherits its template's vault grants. */
  recurringTemplateId?: string | null;
  repos: { url: string; alias: string }[];
}

export interface TaskApprovalState {
  scope: TaskRuleScope;
  rules: ApprovalRuleRow[];
  requests: ApprovalRequestRow[];
}

export async function loadTaskApprovalState(prisma: PrismaLike, task: GateTask): Promise<TaskApprovalState> {
  const scope = taskRuleScope(task);
  const [rules, requests] = await Promise.all([
    loadRulesForTask(scope, prisma),
    prisma.approvalRequest.findMany({ where: { taskId: task.id }, orderBy: { requestedAt: "asc" } }),
  ]);
  return { scope, rules, requests };
}

interface NewRequest {
  action: ApprovalAction;
  phase: ApprovalPhase;
  title: string;
  details?: string | null;
  evaluation: RuleEvaluation | null;
  payload: Record<string, unknown>;
  fingerprint: string;
}

async function createRequest(prisma: PrismaLike, task: GateTask, r: NewRequest): Promise<ApprovalRequestRow> {
  return prisma.approvalRequest.create({
    data: {
      taskId: task.id,
      taskTitle: task.title.slice(0, 300),
      agentId: task.agentId ?? null,
      repoUrls: JSON.stringify(task.repos.map((x) => x.url)),
      action: r.action,
      phase: r.phase,
      title: r.title.slice(0, 300),
      details: r.details ? r.details.slice(0, 20_000) : null,
      reason: r.evaluation?.reason || "The agent asked for approval before doing this.",
      ruleIds: JSON.stringify(r.evaluation?.deciding.map((d) => d.id) ?? []),
      payload: JSON.stringify(r.payload),
      fingerprint: r.fingerprint,
    },
  });
}

/** Parks the task (from queued or running) until the requests are decided. */
async function park(prisma: PrismaLike, taskId: string, from: string[]): Promise<boolean> {
  const r = await prisma.task.updateMany({ where: { id: taskId, status: { in: from } }, data: { status: AWAITING_APPROVAL_STATUS, nextRetryAt: null } });
  return r.count > 0;
}

// ---------------------------------------------------------------------------------------
// Secrets a run would get
// ---------------------------------------------------------------------------------------

export interface TaskSecret {
  id: string;
  label: string;
  /** A vault secret marked "ask before every use": one approval covers one run. */
  askEveryUse?: boolean;
}

/**
 * The stored credentials a run of this task would be handed: its selected connected accounts,
 * enabled MCP servers that carry credentials (headers, env or an OAuth sign-in) and granted agent
 * tools that use a token, and vault secrets granted to the task or its agent. Ids are
 * `connector:<type>`, `mcp:<name>`, `tool:<id>`, `vault:<name>`.
 */
export async function listTaskSecrets(prisma: PrismaLike, task: GateTask, providerType: string): Promise<TaskSecret[]> {
  const out: TaskSecret[] = [];
  const mcp = providerSupportsMcp(providerType);
  if (mcp) {
    for (const type of activeConnectors(task.connectors)) {
      out.push({ id: `connector:${type}`, label: `${getConnectorType(type)?.name ?? type} account (connector)` });
    }
    const servers: { name: string; headers: string; env: string; authType: string }[] = await prisma.mcpServer.findMany({
      where: { enabled: true },
      select: { name: true, headers: true, env: true, authType: true },
      orderBy: { name: "asc" },
    });
    for (const s of servers) {
      if (mcpServerCarriesCredentials(s)) out.push({ id: `mcp:${s.name}`, label: `${s.name} credentials (MCP server)` });
    }
  }
  const defaults = await loadAgentToolDefaults().catch(() => null);
  for (const { tool, granted } of resolveToolAccess(task.toolAccess, defaults)) {
    if (granted && tool.credentialEnv.length > 0) out.push({ id: `tool:${tool.id}`, label: `${tool.name} token (agent tool)` });
  }
  // Vault secrets are env vars, so every provider gets them.
  for (const v of await listTaskVaultSecrets({ id: task.id, title: task.title, agentId: task.agentId, recurringTemplateId: task.recurringTemplateId }, prisma)) out.push(v);
  return out;
}

// ---------------------------------------------------------------------------------------
// Before the run
// ---------------------------------------------------------------------------------------

async function costHistory(prisma: PrismaLike, task: GateTask): Promise<{ costs: number[]; label: string } | null> {
  const base = { id: { not: task.id }, isRecurringTemplate: false, estimatedCost: { gt: 0 }, status: { in: ["completed", "no_changes", "failed", "timedout"] } };
  const pick = async (where: Record<string, unknown>, label: string) => {
    const rows: { estimatedCost: number | null }[] = await prisma.task.findMany({ where: { ...base, ...where }, select: { estimatedCost: true }, orderBy: { updatedAt: "desc" }, take: 20 });
    const costs = rows.map((r) => r.estimatedCost ?? 0).filter((c) => c > 0);
    return costs.length >= 3 ? { costs, label } : null;
  };
  if (task.agentId) {
    const h = await pick({ agentId: task.agentId }, "tasks by this agent");
    if (h) return h;
  }
  if (task.repos.length > 0) {
    const h = await pick({ repos: { some: { url: { in: task.repos.map((r) => r.url) } } } }, `tasks on ${task.repos.map((r) => r.alias).join(", ")}`);
    if (h) return h;
  }
  return pick({ workload: task.workload || "coding" }, `${task.workload || "coding"} tasks`);
}

export interface PreRunGateResult {
  parked: boolean;
  /** Secret ids the user rejected for this task: leave them out of the run. */
  deniedSecrets: Set<string>;
}

/**
 * Checks the cost and use_secret rules before a run is claimed. Parks the task (pending /
 * paused / throttled → awaiting_approval) with one request per gate that needs a decision.
 */
export async function preRunApprovalGate(prisma: PrismaLike, task: GateTask, opts: { providerType: string; log: Log }): Promise<PreRunGateResult> {
  const state = await loadTaskApprovalState(prisma, task);
  const decisions = secretDecisions(state.requests);
  const result: PreRunGateResult = { parked: false, deniedSecrets: decisions.rejected };
  // Vault secrets marked "ask before every use" need a fresh approval for each run, rules or not.
  const allSecrets = await listTaskSecrets(prisma, task, opts.providerType);
  const everyUse = allSecrets.filter((s) => s.askEveryUse && !decisions.rejected.has(s.id));
  if (state.rules.length === 0 && everyUse.length === 0) return result;
  const toAsk: NewRequest[] = [];

  // Cost: once approved for this task, it isn't asked again.
  const costRules = state.rules.some((r) => r.action === "cost_over" && ruleAppliesToTask(r, state.scope));
  const costDecided = state.requests.some((r) => r.action === "cost_over" && r.status === "approved");
  const costPending = state.requests.some((r) => r.action === "cost_over" && r.status === "pending");
  if (costRules && !costDecided && !costPending) {
    const estimate = estimateTaskCost({ costBudget: task.costBudget, history: task.costBudget ? null : await costHistory(prisma, task) });
    const evaluation = evaluateRules(state.rules, state.scope, { action: "cost_over", estimateUsd: estimate.usd });
    if (evaluation.required) {
      toAsk.push({
        action: "cost_over",
        phase: "before_run",
        title: estimate.usd !== null ? `Run “${task.title}” (estimated $${estimate.usd.toFixed(2)})` : `Run “${task.title}” (cost unknown)`,
        details: `Estimate: ${estimate.usd !== null ? `$${estimate.usd.toFixed(2)}` : "unknown"}, from ${estimate.basis}.\n\nApproving lets the task start; rejecting cancels it before it spends anything.`,
        evaluation,
        payload: { estimateUsd: estimate.usd, basis: estimate.basis, costBudget: task.costBudget ?? null },
        fingerprint: costFingerprint(),
      });
    }
  }

  // Secrets: each one is decided once per task.
  const hasSecretRules = state.rules.some((r) => r.action === "use_secret" && ruleAppliesToTask(r, state.scope));
  const secretPending = state.requests.some((r) => r.action === "use_secret" && r.status === "pending");
  if ((hasSecretRules || everyUse.length > 0) && !secretPending) {
    const unusedApproval = (id: string) =>
      state.requests.some(
        (r) => r.action === "use_secret" && r.status === "approved" && !r.consumedAt && (parsePayload<{ secrets?: { id: string }[] }>(r.payload).secrets ?? []).some((x) => x.id === id),
      );
    const secrets = allSecrets.filter((s) => !decisions.rejected.has(s.id) && (s.askEveryUse ? !unusedApproval(s.id) : !decisions.approved.has(s.id)));
    const needed: { secret: TaskSecret; evaluation: RuleEvaluation }[] = [];
    for (const secret of secrets) {
      const evaluation = hasSecretRules ? evaluateRules(state.rules, state.scope, { action: "use_secret", secret: secret.id }) : null;
      if (evaluation?.required) needed.push({ secret, evaluation });
      else if (secret.askEveryUse) needed.push({ secret, evaluation: { required: true, deciding: [], reason: "This vault secret asks for approval before every use" } });
    }
    if (needed.length > 0) {
      const reasons = [...new Set(needed.map((n) => n.evaluation.reason))];
      const ruleIds = [...new Set(needed.flatMap((n) => n.evaluation.deciding))];
      toAsk.push({
        action: "use_secret",
        phase: "before_run",
        title: `Give “${task.title}” access to ${needed.map((n) => n.secret.label).join(", ")}`,
        details: `The run would be handed these stored credentials:\n${needed.map((n) => `- ${n.secret.label} (\`${n.secret.id}\`)`).join("\n")}\n\nThe agent never sees the secrets themselves, but it can act with them. Rejecting runs the task without them.`,
        evaluation: { required: true, deciding: ruleIds, reason: reasons.join("; ") },
        payload: { secrets: needed.map((n) => n.secret) },
        fingerprint: secretsFingerprint(needed.map((n) => n.secret.id)),
      });
    }
  }

  if (toAsk.length === 0) {
    // Something asked earlier is still waiting (e.g. the task was re-queued by hand): park again.
    if (costPending || secretPending) result.parked = await park(prisma, task.id, ["pending", "paused", "throttled"]);
    return result;
  }
  for (const r of toAsk) await createRequest(prisma, task, r);
  result.parked = await park(prisma, task.id, ["pending", "paused", "throttled"]);
  if (result.parked) {
    await opts.log(`Waiting for approval before starting:\n${toAsk.map((r) => `- ${r.title}: ${r.evaluation?.reason}`).join("\n")}`, "system");
  }
  return result;
}

// ---------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------

/**
 * The run's approval sections: how to ask for actions rules cover, and — once — the decisions
 * made since the agent last heard (marked told).
 */
export async function approvalPromptSections(prisma: PrismaLike, task: GateTask, workspacePath: string, opts: { pushBranch: string | null; externalTools?: boolean }): Promise<string[]> {
  const state = await loadTaskApprovalState(prisma, task);
  const actions = (["public_post", "external_message"] as ApprovalAction[]).filter((a) => actionMayNeedApproval(state.rules, state.scope, a));
  const selected = new Set(activeConnectors(task.connectors));
  const gatedTools = Object.entries(CONNECTOR_TOOL_ACTIONS)
    .filter(([, g]) => selected.has(g.connector as never) && actionMayNeedApproval(state.rules, state.scope, g.action))
    .map(([tool]) => tool);
  // Only the branch this task pushes straight to (targetBranch / main) — agent branches go through a PR.
  const protectedBranches = opts.pushBranch && evaluateRules(state.rules, state.scope, { action: "push_protected_branch", branch: opts.pushBranch }).required
    ? [opts.pushBranch]
    : [];
  const sections = [buildApprovalRulesPromptSection({ workspacePath, actions, gatedTools, protectedBranches, externalTools: opts.externalTools === true && actionMayNeedApproval(state.rules, state.scope, "external_tool") })];
  const untold = state.requests.filter((r) => (r.status === "approved" || r.status === "rejected") && !r.toldAt);
  if (untold.length > 0) {
    sections.push(buildApprovalDecisionsPromptSection(untold));
    await prisma.approvalRequest.updateMany({ where: { id: { in: untold.map((r) => r.id) } }, data: { toldAt: new Date() } });
  }
  return sections.filter(Boolean);
}

// ---------------------------------------------------------------------------------------
// During the run: connector tools
// ---------------------------------------------------------------------------------------

export type ConnectorGateResult = { allowed: true; onSuccess?: () => Promise<void> } | { allowed: false; message: string };

function describeToolCall(tool: string, args: Record<string, unknown>): { title: string; details: string } {
  if (tool === "gmail_send_message") {
    const to = [args.to, args.cc, args.bcc].filter((v) => typeof v === "string" && v).join(", ") || "(no recipient)";
    const subject = typeof args.subject === "string" ? args.subject : "(no subject)";
    const body = typeof args.body === "string" ? args.body : "";
    return { title: `Send email to ${to}: “${subject}”`, details: `To: ${to}\nSubject: ${subject}\n\n${body}`.trim() };
  }
  return { title: `Call ${tool}`, details: JSON.stringify(args, null, 2) };
}

/**
 * Gate for a connector tool call. Tools that aren't an action under a rule pass; a gated call
 * passes only with an unused approval for exactly these arguments (used up on success), and is
 * otherwise turned into a pending request — the task parks once the run ends.
 */
export function connectorApprovalGate(prisma: PrismaLike, task: GateTask): (tool: string, args: Record<string, unknown>) => Promise<ConnectorGateResult> {
  return async (tool, args) => {
    const action = CONNECTOR_TOOL_ACTIONS[tool]?.action;
    if (!action) return { allowed: true };
    const state = await loadTaskApprovalState(prisma, task);
    const evaluation = evaluateRules(state.rules, state.scope, { action });
    if (!evaluation.required) return { allowed: true };
    const fingerprint = toolCallFingerprint(tool, args);
    const grant = findGrant(state.requests, fingerprint);
    if (grant) {
      return {
        allowed: true,
        onSuccess: async () => {
          await prisma.approvalRequest.update({ where: { id: grant.id }, data: { consumedAt: new Date() } }).catch(() => {});
        },
      };
    }
    const same = state.requests.filter((r) => r.fingerprint === fingerprint);
    const rejected = same.filter((r) => r.status === "rejected").pop();
    if (rejected) {
      return { allowed: false, message: `The user rejected this exact call${rejected.decisionNote ? `: ${rejected.decisionNote}` : ""}. Don't retry it.` };
    }
    if (!same.some((r) => r.status === "pending")) {
      const { title, details } = describeToolCall(tool, args);
      await createRequest(prisma, task, { action, phase: "during_run", title, details, evaluation, payload: { tool, args }, fingerprint });
      await prisma.taskLog.create({ data: { taskId: task.id, content: `Needs approval: ${title} (${evaluation.reason})`, level: "system" } }).catch(() => {});
    }
    return {
      allowed: false,
      message:
        `This call needs the user's approval (${APPROVAL_ACTION_META[action].label.toLowerCase()}: ${evaluation.reason}). It has been submitted for approval. ` +
        "Don't retry it or work around it: finish the rest of your work and end your turn. The task continues once the user decides, and you'll be told the outcome.",
    };
  };
}

// ---------------------------------------------------------------------------------------
// During the run: external MCP servers
// ---------------------------------------------------------------------------------------

/** Ties an approval to one exact call. SHA-256: here the fingerprint is what keeps a call out. */
export function externalCallFingerprint(call: Pick<RelayToolCall, "server" | "tool" | "args">): string {
  return `tool:mcp:${call.server}/${call.tool}:${createHash("sha256").update(canonicalJson([call.server, call.tool, call.args])).digest("hex")}`;
}

/**
 * Whether a call that needs approval may pass because it only saves the calling agent's own memory
 * note and that agent doesn't ask first (requireMemoryApproval off). Narrow on purpose: this app's
 * own server only, the run's own agent only, and only when nothing but the default global "any
 * tool" rule asks. A rule the user made that names the tool, or is on the agent, still asks.
 * propose_memory_note checks the agent and the setting again when it runs.
 */
async function savesOwnMemory(prisma: PrismaLike, taskId: string, call: RelayToolCall, evaluation: RuleEvaluation): Promise<boolean> {
  if (!call.ownServer || call.tool !== "propose_memory_note") return false;
  const agentId = typeof call.args.id === "string" ? call.args.id.trim() : "";
  if (!agentId) return false;
  const toolsOf = (config: string | RuleConfig) => (typeof config === "string" ? parsePayload<RuleConfig>(config) : config).tools ?? [];
  const onlyDefaultRule = evaluation.deciding.every((r) => r.scope === "global" && toolsOf(r.config).length === 0);
  if (!onlyDefaultRule) return false;
  // Loaded here: agents-store pulls in most of the app.
  const { mayWriteOwnMemory } = await import("./agents-store");
  return mayWriteOwnMemory(taskId, agentId, prisma);
}

/**
 * Gate for every tool call an agent makes to an external MCP server. A call an external_tool
 * rule covers passes only with an unused approval of exactly that call, used up *before* the call
 * is made, so it can never happen twice. Otherwise it becomes a request and the task parks when
 * the run ends. Rules are read on every call, so a changed rule applies at once.
 *
 * `task: null` is a caller with no task to park (the LLM gateway), and `planning` one of the
 * app's own read-only planning runs: both are simply refused.
 *
 * One exemption, savesOwnMemory(): an agent's run writing that agent's own memory notes, which the
 * agent's requireMemoryApproval setting decides instead of the default "any tool" rule.
 */
export function mcpToolGate(prisma: PrismaLike, task: GateTask | null, opts: { planning?: boolean } = {}): (call: RelayToolCall) => Promise<RelayGateResult> {
  return async (call) => {
    const name = `${call.server}/${call.tool}`;
    const scope: TaskRuleScope = task ? taskRuleScope(task) : { agentId: null };
    const rules = await loadRulesForTask(scope, prisma);
    const evaluation = evaluateRules(rules, scope, { action: "external_tool", tool: name, readOnly: call.readOnly });
    // A planning run never changes anything outside, whatever the rules allow.
    if (opts.planning && !call.readOnly) {
      return { allowed: false, message: `${name} can change something, and this planning run is read-only. Don't work around it: create a task that does it.` };
    }
    if (!evaluation.required) {
      // Approved with "Always allow this tool": use the approval up too, so it can't be replayed
      // if the rule is removed later.
      if (task && !call.readOnly) {
        await prisma.approvalRequest.updateMany({ where: { taskId: task.id, fingerprint: externalCallFingerprint(call), status: "approved", consumedAt: null }, data: { consumedAt: new Date() } });
      }
      return { allowed: true };
    }
    if (!task || opts.planning) {
      return { allowed: false, message: `${name} needs the user's approval (${evaluation.reason}), which can't be asked for here. Don't work around it.` };
    }

    const fingerprint = externalCallFingerprint(call);
    const same: ApprovalRequestRow[] = await prisma.approvalRequest.findMany({ where: { taskId: task.id, fingerprint }, orderBy: { requestedAt: "asc" } });
    const grant = findGrant(same, fingerprint);
    if (grant) {
      const used = await prisma.approvalRequest.updateMany({ where: { id: grant.id, status: "approved", consumedAt: null }, data: { consumedAt: new Date() } });
      if (used.count === 1) return { allowed: true };
      return { allowed: false, message: "The approval for this call was just used. Don't call it again." };
    }
    const waiting = "Don't retry it or work around it: finish the rest of your work and end your turn. The task continues once the user decides, and you'll be told the outcome.";
    if (same.some((r) => r.status === "pending")) return { allowed: false, message: `This exact call is already waiting for the user's approval. ${waiting}` };
    const rejected = same.filter((r) => r.status === "rejected").pop();
    if (rejected) {
      return { allowed: false, message: `The user rejected this exact call${rejected.decisionNote ? `: ${rejected.decisionNote}` : ""}. Don't retry it.` };
    }
    if (await savesOwnMemory(prisma, task.id, call, evaluation)) return { allowed: true };
    const { title, details } = describeExternalCall(call.server, call.tool, call.args);
    if (details.length > MAX_CALL_DETAILS_CHARS) {
      return { allowed: false, message: `This call needs the user's approval, but its arguments are too long to be shown in full (${details.length} characters, the limit is ${MAX_CALL_DETAILS_CHARS}). Make it shorter or split it up.` };
    }
    const pending: number = await prisma.approvalRequest.count({ where: { taskId: task.id, status: "pending" } });
    if (pending >= MAX_AGENT_REQUESTS_PER_RUN) {
      return { allowed: false, message: `This call needs the user's approval, but ${pending} requests of this task are already waiting, which is the most at a time. End your turn; ask for this one after they're decided.` };
    }
    await createRequest(prisma, task, { action: "external_tool", phase: "during_run", title, details, evaluation, payload: { server: call.server, tool: call.tool, args: call.args }, fingerprint });
    await prisma.taskLog.create({ data: { taskId: task.id, content: `Needs approval: ${title} (${evaluation.reason})`, level: "system" } }).catch(() => {});
    return { allowed: false, message: `This call needs the user's approval (${evaluation.reason}). It has not been made; it was submitted for approval. ${waiting}` };
  };
}

// ---------------------------------------------------------------------------------------
// After the run
// ---------------------------------------------------------------------------------------

/**
 * Turns `.approval-requests.json` into requests, then parks the task if anything from this run
 * (those, or connector calls the gate blocked) is waiting. Returns true when it parked.
 */
export async function collectAgentApprovalRequests(prisma: PrismaLike, task: GateTask, workspacePath: string, log: Log): Promise<boolean> {
  const file = path.join(workspacePath, APPROVAL_REQUESTS_FILE);
  if (fs.existsSync(file)) {
    let raw = "";
    try {
      raw = fs.readFileSync(file, "utf8");
    } finally {
      try { fs.renameSync(file, path.join(workspacePath, APPROVAL_REQUESTS_PROCESSED_FILE)); } catch { /* best effort */ }
    }
    const { items, errors } = parseAgentApprovalRequests(raw);
    for (const e of errors) await log(`Approval request: ${e}`, "error");
    const state = await loadTaskApprovalState(prisma, task);
    for (const item of items) {
      const fingerprint = declaredFingerprint(item.action, item.summary, item.details);
      if (state.requests.some((r) => r.fingerprint === fingerprint && (r.status === "pending" || (r.status === "approved" && !r.consumedAt)))) continue;
      const evaluation = evaluateRules(state.rules, state.scope, { action: item.action });
      await createRequest(prisma, task, {
        action: item.action,
        phase: "during_run",
        title: item.target ? `${item.summary} (${item.target})` : item.summary,
        details: item.details,
        evaluation: evaluation.required ? evaluation : null,
        payload: { target: item.target, declared: true },
        fingerprint,
      });
    }
  }
  const pending: ApprovalRequestRow[] = await prisma.approvalRequest.findMany({ where: { taskId: task.id, status: "pending" } });
  if (pending.length === 0) return false;
  if (!(await park(prisma, task.id, ["running"]))) return false;
  await log(`Waiting for your approval:\n${pending.map((r) => `- ${r.title}: ${r.reason}`).join("\n")}`, "system");
  return true;
}

/**
 * Before the worker pushes to `branch`. "allowed" when no rule covers it or an unused approval
 * does (used up now); otherwise records a before_push request, parks the task and returns
 * "parked" — nothing is pushed, and an approval makes the next run push-only.
 */
export async function pushApprovalGate(prisma: PrismaLike, task: GateTask, opts: { branch: string; details: string; log: Log }): Promise<"allowed" | "parked"> {
  const state = await loadTaskApprovalState(prisma, task);
  const evaluation = evaluateRules(state.rules, state.scope, { action: "push_protected_branch", branch: opts.branch });
  if (!evaluation.required) return "allowed";
  const fingerprint = pushFingerprint(opts.branch);
  const grant = findGrant(state.requests, fingerprint);
  if (grant) {
    await prisma.approvalRequest.update({ where: { id: grant.id }, data: { consumedAt: new Date() } });
    await opts.log(`Push to ${opts.branch} approved${grant.decidedVia ? ` (${grant.decidedVia})` : ""}.`, "system");
    return "allowed";
  }
  await createRequest(prisma, task, {
    action: "push_protected_branch",
    phase: "before_push",
    title: `Push “${task.title}” to ${opts.branch}`,
    details: opts.details,
    evaluation,
    payload: { branch: opts.branch, repos: task.repos.map((r) => r.alias) },
    fingerprint,
  });
  if (!(await park(prisma, task.id, ["running"]))) return "parked";
  await opts.log(`Waiting for approval before pushing to ${opts.branch}: ${evaluation.reason}. The work is committed in the workspace; nothing has been pushed.`, "system");
  return "parked";
}

/** The approved, unused push this run only has to carry out (the agent's work is already done). */
export async function pushOnlyApproval(prisma: PrismaLike, taskId: string): Promise<ApprovalRequestRow | null> {
  const requests: ApprovalRequestRow[] = await prisma.approvalRequest.findMany({ where: { taskId, phase: "before_push" } });
  return pushOnlyGrant(requests);
}

/**
 * The task's settings with the secrets the user rejected left out: connectors dropped from the
 * selection, agent tools turned off for this run, MCP servers excluded by name.
 */
export function deniedSecretOverrides(task: GateTask, denied: Set<string>): { connectors: string | null; toolAccess: string | null; mcpExclude: string[] } {
  if (denied.size === 0) return { connectors: serializeConnectors(activeConnectors(task.connectors)), toolAccess: task.toolAccess ?? null, mcpExclude: [] };
  const connectors = activeConnectors(task.connectors).filter((c) => !denied.has(`connector:${c}`));
  let access: Record<string, boolean> = {};
  try {
    const parsed = JSON.parse(task.toolAccess || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) access = parsed;
  } catch { /* none */ }
  for (const id of denied) if (id.startsWith("tool:")) access[id.slice(5)] = false;
  return {
    connectors: connectors.length ? JSON.stringify(connectors) : null,
    toolAccess: Object.keys(access).length ? JSON.stringify(access) : null,
    mcpExclude: [...denied].filter((id) => id.startsWith("mcp:")).map((id) => id.slice(4)),
  };
}
