// Approval rules: risky actions that need the user's go-ahead before an agent (or the worker on
// its behalf) does them. Set globally or per agent (repository-scoped rules were removed: guardrails
// for a repo's work are set on the agents that own it — see src/lib/repo-rule-conversion.ts).
//
// Pure: the vocabulary (actions, scopes, effects), rule config validation, which rules apply to a
// task and whether they require approval (the most specific matching rule decides), the cost
// estimate, fingerprints that tie an approval to exactly one action, the agent's request file
// (.approval-requests.json), the prompt sections and the outcome of a decision. No I/O —
// unit-tested in src/lib/__tests__/approval-rules.test.ts. The DB half is
// src/lib/approval-rules-store.ts (CRUD, listing, decisions), the worker half
// src/lib/approval-gates-runtime.ts (the gates). See docs/architecture/approval-rules.md.

// ---------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------

export const APPROVAL_ACTIONS = ["push_protected_branch", "public_post", "external_message", "cost_over", "use_secret", "external_tool"] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

/** When the gate for an action runs. */
export const APPROVAL_PHASES = ["before_run", "before_push", "during_run"] as const;
export type ApprovalPhase = (typeof APPROVAL_PHASES)[number];

export const RULE_SCOPES = ["global", "agent"] as const;
export type RuleScope = (typeof RULE_SCOPES)[number];

/** The scope repository rules had. Refused on create and filter; old rows are converted on startup. */
export const REMOVED_REPOSITORY_SCOPE = "repository";
export const REPOSITORY_SCOPE_REMOVED_MESSAGE =
  "Repository-scoped rules were removed — use a global rule (scope 'global') or a rule on the agent that works in the repository (scope 'agent' with agentId).";

export const RULE_EFFECTS = ["require", "allow"] as const;
export type RuleEffect = (typeof RULE_EFFECTS)[number];

export const REQUEST_STATUSES = ["pending", "approved", "rejected", "cancelled"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export interface ApprovalActionMeta {
  label: string;
  /** What a "require" rule means, for the rules list. */
  description: string;
  phase: ApprovalPhase;
  /** What happens when the user rejects it. */
  onReject: string;
}

export const APPROVAL_ACTION_META: Record<ApprovalAction, ApprovalActionMeta> = {
  push_protected_branch: {
    label: "Push to a protected branch",
    description: "Before the worker pushes a task's work straight to a matching branch (e.g. main), it stops and asks.",
    phase: "before_push",
    onReject: "Nothing is pushed; the task goes back to the agent with your reason.",
  },
  public_post: {
    label: "Post publicly",
    description: "Before an agent publishes, schedules or replies on social media or anywhere public, it asks with the exact content.",
    phase: "during_run",
    onReject: "Nothing is posted; the task goes back to the agent with your reason.",
  },
  external_message: {
    label: "Send an external message",
    description: "Before an agent sends an email, a support reply or any message to someone outside, it asks with the exact message. Gmail's send tool is blocked until approved.",
    phase: "during_run",
    onReject: "Nothing is sent; the task goes back to the agent with your reason.",
  },
  cost_over: {
    label: "Expensive task",
    description: "Before a task estimated over the limit starts, it waits for approval.",
    phase: "before_run",
    onReject: "The task is cancelled before it spends anything.",
  },
  use_secret: {
    label: "Use a stored secret",
    description: "Before a task runs with access to a connected account, an MCP server's credentials, an agent tool token or a vault secret, it asks.",
    phase: "before_run",
    onReject: "The task runs without those credentials, and the agent is told why.",
  },
  external_tool: {
    label: "Act through an external connection",
    description: "Before an agent uses an MCP server's tool that can change something, the app blocks the call and asks with the exact details. Tools the server marks as read-only aren't affected.",
    phase: "during_run",
    onReject: "The call isn't made; the task goes back to the agent with your reason.",
  },
};

export const RULE_SCOPE_LABELS: Record<RuleScope, string> = {
  global: "Global",
  agent: "Agent",
};

const SCOPE_RANK: Record<RuleScope, number> = { global: 0, agent: 1 };

export const DEFAULT_PROTECTED_BRANCHES = ["main", "master"];

/** The agent's request file, at the workspace root (outside every repo, never committed). */
export const APPROVAL_REQUESTS_FILE = ".approval-requests.json";
export const APPROVAL_REQUESTS_PROCESSED_FILE = ".approval-requests.processed.json";

/** Connector tools that are an action under a rule: blocked until an approval grants the exact call. */
export const CONNECTOR_TOOL_ACTIONS: Record<string, { action: "public_post" | "external_message"; connector: string }> = {
  gmail_send_message: { action: "external_message", connector: "gmail" },
};

/** Actions an agent may ask for itself in .approval-requests.json. */
export const AGENT_REQUESTABLE_ACTIONS = ["public_post", "external_message"] as const satisfies readonly ApprovalAction[];

export const MAX_RULE_NOTE_CHARS = 500;
export const MAX_REQUEST_SUMMARY_CHARS = 200;
export const MAX_REQUEST_DETAILS_CHARS = 8000;
export const MAX_AGENT_REQUESTS_PER_RUN = 10;

/**
 * Labels of the app's own read-only planning runs — an agent's planning cycle
 * (CYCLE_TASK_LABEL). They have budgets of their own and change nothing, so the before-run
 * gates (cost, secrets) skip them. ("suggestion-scan", the old per-repo scan's label, no longer
 * skips anything.)
 */
export const INTERNAL_RUN_LABELS = ["agent-cycle"];

/** Whether a task (by its labels JSON) is one of the app's own planning runs. */
export function isInternalPlanningRun(labels: string | null | undefined): boolean {
  let list: unknown = [];
  try {
    list = labels ? JSON.parse(labels) : [];
  } catch {
    return false;
  }
  return Array.isArray(list) && list.some((l) => typeof l === "string" && INTERNAL_RUN_LABELS.includes(l.trim().toLowerCase()));
}

export function isApprovalAction(v: unknown): v is ApprovalAction {
  return typeof v === "string" && (APPROVAL_ACTIONS as readonly string[]).includes(v);
}
export function isRuleScope(v: unknown): v is RuleScope {
  return typeof v === "string" && (RULE_SCOPES as readonly string[]).includes(v);
}
export function isRuleEffect(v: unknown): v is RuleEffect {
  return typeof v === "string" && (RULE_EFFECTS as readonly string[]).includes(v);
}
export function isRequestStatus(v: unknown): v is RequestStatus {
  return typeof v === "string" && (REQUEST_STATUSES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------------------
// Rule config
// ---------------------------------------------------------------------------------------

export interface RuleConfig {
  /** push_protected_branch: branch names or globs ("release/*"). */
  branches?: string[];
  /** cost_over: the limit in USD. require = "over this"; allow = "up to this" (absent = any cost). */
  usd?: number;
  /** cost_over + require: also ask when there's no estimate yet. */
  requireWhenUnknown?: boolean;
  /** use_secret: secret ids or globs ("connector:gmail", "mcp:*", "tool:github-cli", "vault:stripe-*"); empty = any. */
  secrets?: string[];
  /** external_tool: "<server>/<tool>" names or globs ("whosfree/*"); empty = any. */
  tools?: string[];
}

type Ok<T> = { ok: true; value: T };
type Err = { ok: false; error: string };

function stringList(raw: unknown, field: string, max: number, maxLen: number): Ok<string[]> | Err {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  const list = typeof raw === "string" ? raw.split(/[,\n]/) : raw;
  if (!Array.isArray(list)) return { ok: false, error: `'${field}' must be a list of strings.` };
  const out: string[] = [];
  for (const v of list) {
    if (typeof v !== "string") return { ok: false, error: `'${field}' must be a list of strings.` };
    const t = v.trim();
    if (!t) continue;
    if (t.length > maxLen) return { ok: false, error: `Each entry in '${field}' must be at most ${maxLen} characters.` };
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > max) return { ok: false, error: `'${field}' takes at most ${max} entries.` };
  return { ok: true, value: out };
}

/** Validates and normalizes a rule's config for its action and effect. */
export function normalizeRuleConfig(action: ApprovalAction, effect: RuleEffect, raw: unknown): Ok<RuleConfig> | Err {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      obj = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return { ok: false, error: "'config' must be a JSON object." };
    }
  } else if (raw !== undefined && raw !== null) {
    obj = raw as Record<string, unknown>;
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { ok: false, error: "'config' must be an object." };

  if (action === "push_protected_branch") {
    const b = stringList(obj.branches, "config.branches", 50, 200);
    if (!b.ok) return b;
    return { ok: true, value: { branches: b.value.length ? b.value : [...DEFAULT_PROTECTED_BRANCHES] } };
  }
  if (action === "cost_over") {
    const out: RuleConfig = {};
    if (obj.usd !== undefined && obj.usd !== null && obj.usd !== "") {
      const n = Number(obj.usd);
      if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return { ok: false, error: "'config.usd' must be a number of dollars from 0 to 1,000,000." };
      out.usd = Math.round(n * 100) / 100;
    }
    if (effect === "require" && out.usd === undefined) return { ok: false, error: "A cost rule needs 'config.usd', the limit in dollars." };
    if (effect === "require" && obj.requireWhenUnknown === true) out.requireWhenUnknown = true;
    return { ok: true, value: out };
  }
  if (action === "use_secret") {
    const s = stringList(obj.secrets, "config.secrets", 50, 200);
    if (!s.ok) return s;
    for (const id of s.value) {
      if (!/^(connector|mcp|tool|vault):[A-Za-z0-9_*.-]+$|^\*$/.test(id)) {
        return { ok: false, error: `'${id}' isn't a secret id — use connector:<type>, mcp:<server name>, tool:<tool id> or vault:<secret name> (* matches anything).` };
      }
    }
    return { ok: true, value: { secrets: s.value } };
  }
  if (action === "external_tool") {
    const t = stringList(obj.tools, "config.tools", 100, 300);
    if (!t.ok) return t;
    for (const id of t.value) {
      if (id !== "*" && !/^[A-Za-z0-9_*-]+\/[^\s/][^\s]*$/.test(id)) {
        return { ok: false, error: `'${id}' isn't a tool — use <server>/<tool>, e.g. support/reply_to_ticket or support/* (* matches anything).` };
      }
    }
    return { ok: true, value: { tools: t.value } };
  }
  return { ok: true, value: {} };
}

export function parseRuleConfig(raw: string | null | undefined): RuleConfig {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as RuleConfig) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------------------
// Rules and evaluation
// ---------------------------------------------------------------------------------------

export interface ApprovalRuleLike {
  id: string;
  scope: string;
  agentId: string | null;
  action: string;
  effect: string;
  config: string | RuleConfig;
  enabled: boolean;
  note?: string | null;
}

/** What a task is, for deciding which rules apply to it: global rules always, agent rules for its agent. */
export interface TaskRuleScope {
  agentId: string | null;
}

/** The thing being checked: one action and its particulars. */
export type ApprovalSubject =
  | { action: "push_protected_branch"; branch: string }
  | { action: "public_post" }
  | { action: "external_message" }
  | { action: "cost_over"; estimateUsd: number | null }
  | { action: "use_secret"; secret: string }
  | { action: "external_tool"; tool: string; readOnly: boolean };

/** Glob with `*` only (matches any run of characters, slashes included). */
export function globMatch(pattern: string, value: string, caseInsensitive = false): boolean {
  const esc = pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${esc}$`, caseInsensitive ? "i" : "").test(value);
}

function configOf(rule: ApprovalRuleLike): RuleConfig {
  return typeof rule.config === "string" ? parseRuleConfig(rule.config) : rule.config ?? {};
}

export function ruleAppliesToTask(rule: ApprovalRuleLike, task: TaskRuleScope): boolean {
  if (!rule.enabled) return false;
  if (rule.scope === "global") return true;
  if (rule.scope === "agent") return !!task.agentId && rule.agentId === task.agentId;
  return false;
}

/** Whether a rule (already known to apply to the task) covers this subject. */
export function ruleMatchesSubject(rule: ApprovalRuleLike, subject: ApprovalSubject): boolean {
  if (rule.action !== subject.action) return false;
  const c = configOf(rule);
  switch (subject.action) {
    case "push_protected_branch": {
      const branches = c.branches?.length ? c.branches : DEFAULT_PROTECTED_BRANCHES;
      return branches.some((b) => globMatch(b, subject.branch));
    }
    case "cost_over": {
      if (rule.effect === "allow") {
        // "Allow up to $X": covers a known estimate at or under X; no limit covers anything.
        if (c.usd === undefined) return true;
        return subject.estimateUsd !== null && subject.estimateUsd <= c.usd;
      }
      if (subject.estimateUsd === null) return !!c.requireWhenUnknown;
      return c.usd !== undefined && subject.estimateUsd > c.usd;
    }
    case "use_secret": {
      const list = c.secrets ?? [];
      return list.length === 0 || list.some((p) => globMatch(p, subject.secret, true));
    }
    case "external_tool": {
      const list = c.tools ?? [];
      // A read-only tool is only covered when a rule names it exactly.
      if (subject.readOnly) return list.includes(subject.tool);
      return list.length === 0 || list.some((p) => globMatch(p, subject.tool));
    }
    default:
      return true;
  }
}

export interface RuleEvaluation {
  required: boolean;
  /** The rules that decided (the most specific matching scope). */
  deciding: ApprovalRuleLike[];
  /** Why, in words ("" when nothing matched). */
  reason: string;
}

/**
 * Whether `subject` needs approval for this task. Of the rules that apply and match, the most
 * specific scope (agent > global) decides; within it a "require" beats an "allow" (for external_tool,
 * after the rules naming the tool most closely are picked). So requires
 * add up across scopes, and an "allow" on an agent exempts its tasks from a broader global
 * "require".
 */
export function evaluateRules(rules: ApprovalRuleLike[], task: TaskRuleScope, subject: ApprovalSubject): RuleEvaluation {
  const matching = rules.filter((r) => ruleAppliesToTask(r, task) && ruleMatchesSubject(r, subject));
  if (matching.length === 0) return { required: false, deciding: [], reason: "" };
  const rank = (r: ApprovalRuleLike) => SCOPE_RANK[r.scope as RuleScope] ?? 0;
  const top = Math.max(...matching.map(rank));
  let deciding = matching.filter((r) => rank(r) === top);
  if (subject.action === "external_tool") {
    // The default rule asks for every tool, so within a scope the rule that names the tool most
    // closely decides: an exact name, then a pattern, then "any". A tie still asks.
    const closeness = (r: ApprovalRuleLike) => {
      const list = configOf(r).tools ?? [];
      return list.includes(subject.tool) ? 2 : list.some((p) => p !== "*") ? 1 : 0;
    };
    const closest = Math.max(...deciding.map(closeness));
    deciding = deciding.filter((r) => closeness(r) === closest);
  }
  const requires = deciding.filter((r) => r.effect === "require");
  if (requires.length === 0) {
    return { required: false, deciding, reason: deciding.map((r) => describeRule(r)).join("; ") };
  }
  return { required: true, deciding: requires, reason: requires.map((r) => describeRule(r)).join("; ") };
}

/** Rules that could ever ask for this action on this task (for the prompt). */
export function actionMayNeedApproval(rules: ApprovalRuleLike[], task: TaskRuleScope, action: ApprovalAction): boolean {
  return rules.some((r) => r.action === action && r.effect === "require" && ruleAppliesToTask(r, task));
}

function money(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** One line describing a rule ("Global rule: pushing to main or master needs approval"). */
export function describeRule(rule: ApprovalRuleLike, scopeName?: string | null): string {
  const c = configOf(rule);
  const where = rule.scope === "global"
    ? "Global rule"
    : rule.scope === "agent"
    ? `Agent rule${scopeName ? ` (${scopeName})` : ""}`
    : "Rule";
  const allow = rule.effect === "allow";
  let what: string;
  switch (rule.action) {
    case "push_protected_branch": {
      const b = (c.branches?.length ? c.branches : DEFAULT_PROTECTED_BRANCHES).join(", ");
      what = allow ? `pushing to ${b} is allowed without approval` : `pushing to ${b} needs approval`;
      break;
    }
    case "public_post":
      what = allow ? "posting publicly is allowed without approval" : "posting publicly needs approval";
      break;
    case "external_message":
      what = allow ? "sending external messages is allowed without approval" : "sending an external message needs approval";
      break;
    case "cost_over":
      what = allow
        ? c.usd === undefined ? "tasks of any cost run without approval" : `tasks estimated up to ${money(c.usd)} run without approval`
        : `tasks estimated over ${money(c.usd ?? 0)} need approval${c.requireWhenUnknown ? " (and tasks with no estimate yet)" : ""}`;
      break;
    case "use_secret": {
      const s = c.secrets?.length ? c.secrets.join(", ") : "any stored secret";
      what = allow ? `using ${s} is allowed without approval` : `using ${s} needs approval`;
      break;
    }
    case "external_tool": {
      const t = c.tools?.length ? c.tools.join(", ") : "any external connection's tools that can change something";
      what = allow ? `using ${t} is allowed without approval` : `using ${t} needs approval`;
      break;
    }
    default:
      what = `${rule.action} ${allow ? "allowed" : "needs approval"}`;
  }
  return `${where}: ${what}${rule.note ? ` — ${rule.note}` : ""}`;
}

// ---------------------------------------------------------------------------------------
// Rule input (create / update)
// ---------------------------------------------------------------------------------------

export interface RuleInput {
  scope?: unknown;
  repoUrl?: unknown;
  agentId?: unknown;
  action?: unknown;
  effect?: unknown;
  config?: unknown;
  note?: unknown;
  enabled?: unknown;
}

export interface RuleColumns {
  scope: RuleScope;
  agentId: string | null;
  action: ApprovalAction;
  effect: RuleEffect;
  config: RuleConfig;
  note: string | null;
  enabled: boolean;
}

/**
 * Validates a create (no `existing`) or an update (merged over `existing`: omitted = unchanged).
 * The scope's target (the agent id) is checked to exist by the store. Scope 'repository' and a
 * repoUrl are refused (repository rules were removed).
 */
export function validateRuleInput(input: RuleInput, existing?: RuleColumns): Ok<RuleColumns> | Err {
  const pick = <K extends keyof RuleInput>(k: K) => (input[k] === undefined ? undefined : input[k]);
  const scope = pick("scope") ?? existing?.scope ?? "global";
  if (scope === REMOVED_REPOSITORY_SCOPE || (input.repoUrl !== undefined && input.repoUrl !== null)) {
    return { ok: false, error: REPOSITORY_SCOPE_REMOVED_MESSAGE };
  }
  if (!isRuleScope(scope)) return { ok: false, error: "'scope' must be one of: global, agent." };
  const action = pick("action") ?? existing?.action;
  if (!isApprovalAction(action)) return { ok: false, error: `'action' must be one of: ${APPROVAL_ACTIONS.join(", ")}.` };
  const effect = pick("effect") ?? existing?.effect ?? "require";
  if (!isRuleEffect(effect)) return { ok: false, error: "'effect' must be \"require\" or \"allow\"." };

  let agentId: string | null = null;
  if (scope === "agent") {
    const a = pick("agentId") ?? existing?.agentId;
    if (typeof a !== "string" || !a.trim()) return { ok: false, error: "An agent rule needs 'agentId'." };
    agentId = a.trim();
  }

  const rawConfig = input.config !== undefined ? input.config : existing && existing.action === action ? existing.config : undefined;
  const config = normalizeRuleConfig(action, effect, rawConfig);
  if (!config.ok) return config;

  let note: string | null = existing?.note ?? null;
  if (input.note !== undefined) {
    if (input.note !== null && typeof input.note !== "string") return { ok: false, error: "'note' must be a string." };
    note = typeof input.note === "string" && input.note.trim() ? input.note.trim() : null;
    if (note && note.length > MAX_RULE_NOTE_CHARS) return { ok: false, error: `'note' must be at most ${MAX_RULE_NOTE_CHARS} characters.` };
  }
  let enabled = existing?.enabled ?? true;
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== "boolean") return { ok: false, error: "'enabled' must be true or false." };
    enabled = input.enabled;
  }
  return { ok: true, value: { scope, agentId, action, effect, config: config.value, note, enabled } };
}

// ---------------------------------------------------------------------------------------
// Cost estimate
// ---------------------------------------------------------------------------------------

export interface CostEstimate {
  usd: number | null;
  /** How it was worked out, for the Inbox ("its cost budget", "median of 7 similar tasks"). */
  basis: string;
}

export const MIN_COST_SAMPLES = 3;

/**
 * A task's expected cost before it runs: its cost budget when set (the most it may spend), else
 * the median cost of recent similar finished tasks (same agent, else same repo, else same
 * workload — the caller passes the first group with enough samples), else unknown.
 */
export function estimateTaskCost(input: { costBudget?: number | null; history?: { costs: number[]; label: string } | null }): CostEstimate {
  if (typeof input.costBudget === "number" && input.costBudget > 0) {
    return { usd: input.costBudget, basis: "the task's cost budget (the most it may spend)" };
  }
  const costs = (input.history?.costs ?? []).filter((c) => Number.isFinite(c) && c > 0).sort((a, b) => a - b);
  if (costs.length >= MIN_COST_SAMPLES) {
    const mid = Math.floor(costs.length / 2);
    const median = costs.length % 2 ? costs[mid] : (costs[mid - 1] + costs[mid]) / 2;
    return { usd: Math.round(median * 100) / 100, basis: `the median cost of the last ${costs.length} ${input.history!.label}` };
  }
  return { usd: null, basis: "no cost budget and too few similar finished tasks to estimate from" };
}

// ---------------------------------------------------------------------------------------
// Fingerprints (an approval grants exactly one action)
// ---------------------------------------------------------------------------------------

/** JSON with object keys sorted, so equal values always serialize the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Two 32-bit FNV-1a passes (different seeds), hex. Not a security boundary — just "the same call again". */
export function stableHash(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const pass = (seed: number) => {
    let h = seed >>> 0;
    for (const byte of bytes) {
      h ^= byte;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  };
  return pass(0x811c9dc5) + pass(0x050c5d1f);
}

export function pushFingerprint(branch: string): string {
  return `push:${branch}`;
}
export function costFingerprint(): string {
  return "cost";
}
export function secretsFingerprint(ids: string[]): string {
  return `secrets:${[...ids].sort().join(",")}`;
}
export function toolCallFingerprint(tool: string, args: unknown): string {
  return `tool:${tool}:${stableHash(canonicalJson(args ?? {}))}`;
}
export function declaredFingerprint(action: string, summary: string, details: string): string {
  return `declared:${action}:${stableHash(`${summary}\n${details}`)}`;
}

// ---------------------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------------------

export interface RequestRowLike {
  id: string;
  action: string;
  phase: string;
  status: string;
  fingerprint: string;
  title: string;
  details?: string | null;
  decisionNote?: string | null;
  payload?: string | null;
  requestedAt?: Date | string;
  decidedAt?: Date | string | null;
  toldAt?: Date | string | null;
  consumedAt?: Date | string | null;
}

/** An approved, unused grant for exactly this fingerprint (oldest first). */
export function findGrant<T extends RequestRowLike>(requests: T[], fingerprint: string): T | null {
  return requests.find((r) => r.status === "approved" && !r.consumedAt && r.fingerprint === fingerprint) ?? null;
}

export function parsePayload<T = Record<string, unknown>>(raw: string | null | undefined): T {
  if (!raw) return {} as T;
  try {
    const v = JSON.parse(raw);
    return (v && typeof v === "object" ? v : {}) as T;
  } catch {
    return {} as T;
  }
}

/** The secrets this task's decided requests approved or rejected (the latest decision wins). */
export function secretDecisions(requests: RequestRowLike[]): { approved: Set<string>; rejected: Set<string> } {
  const approved = new Set<string>();
  const rejected = new Set<string>();
  const decided = requests
    .filter((r) => r.action === "use_secret" && (r.status === "approved" || r.status === "rejected"))
    .sort((a, b) => new Date(a.decidedAt ?? 0).getTime() - new Date(b.decidedAt ?? 0).getTime());
  for (const r of decided) {
    const ids = parsePayload<{ secrets?: { id: string }[] }>(r.payload).secrets?.map((s) => s.id) ?? [];
    for (const id of ids) {
      if (r.status === "approved") {
        approved.add(id);
        rejected.delete(id);
      } else {
        rejected.add(id);
        approved.delete(id);
      }
    }
  }
  return { approved, rejected };
}

/**
 * The next run only pushes: the latest push request was approved and not used yet, so the
 * agent's work is already done and waiting in the workspace.
 */
export function pushOnlyGrant<T extends RequestRowLike>(requests: T[]): T | null {
  const pushes = requests
    .filter((r) => r.phase === "before_push" && r.status !== "cancelled")
    .sort((a, b) => new Date(b.requestedAt ?? 0).getTime() - new Date(a.requestedAt ?? 0).getTime());
  const latest = pushes[0];
  return latest && latest.status === "approved" && !latest.consumedAt ? latest : null;
}

// ---------------------------------------------------------------------------------------
// The agent's request file
// ---------------------------------------------------------------------------------------

export interface AgentApprovalRequest {
  action: (typeof AGENT_REQUESTABLE_ACTIONS)[number];
  summary: string;
  details: string;
  target: string | null;
}

/** Parses `.approval-requests.json`: an array (or one object) of { action, summary, details, target? }. */
export function parseAgentApprovalRequests(raw: string): { items: AgentApprovalRequest[]; errors: string[] } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { items: [], errors: [`${APPROVAL_REQUESTS_FILE} isn't valid JSON.`] };
  }
  const list = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  const items: AgentApprovalRequest[] = [];
  const errors: string[] = [];
  list.slice(0, MAX_AGENT_REQUESTS_PER_RUN).forEach((entry, i) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const action = e.action;
    if (typeof action !== "string" || !(AGENT_REQUESTABLE_ACTIONS as readonly string[]).includes(action)) {
      errors.push(`Entry ${i + 1}: 'action' must be one of ${AGENT_REQUESTABLE_ACTIONS.join(", ")}.`);
      return;
    }
    const summary = typeof e.summary === "string" ? e.summary.replace(/\s+/g, " ").trim() : "";
    if (!summary) {
      errors.push(`Entry ${i + 1}: 'summary' (what will happen, one line) is required.`);
      return;
    }
    const details = typeof e.details === "string" ? e.details.trim() : "";
    if (!details) {
      errors.push(`Entry ${i + 1}: 'details' (the exact content to post or send) is required.`);
      return;
    }
    const target = typeof e.target === "string" && e.target.trim() ? e.target.trim().slice(0, 200) : null;
    items.push({
      action: action as AgentApprovalRequest["action"],
      summary: summary.slice(0, MAX_REQUEST_SUMMARY_CHARS),
      details: details.slice(0, MAX_REQUEST_DETAILS_CHARS),
      target,
    });
  });
  if (list.length > MAX_AGENT_REQUESTS_PER_RUN) errors.push(`Only the first ${MAX_AGENT_REQUESTS_PER_RUN} requests are used.`);
  return { items, errors };
}

// ---------------------------------------------------------------------------------------
// Prompt sections
// ---------------------------------------------------------------------------------------

const ACTION_PROMPT: Partial<Record<ApprovalAction, string>> = {
  public_post: "post anything publicly — publishing, scheduling or replying on social media, a public comment, a blog post",
  external_message: "send a message to anyone outside — an email, a support or customer reply, a message on another platform",
};

/**
 * "## Actions that need the user's approval": which actions this task must ask for, and how.
 * Empty when no rule could apply.
 */
export function buildApprovalRulesPromptSection(input: {
  workspacePath: string;
  /** Agent-facing actions some rule requires approval for. */
  actions: ApprovalAction[];
  /** Protected branch patterns, when the worker will ask before pushing to one. */
  protectedBranches?: string[];
  /** Connector tools that are blocked until approved (e.g. gmail_send_message). */
  gatedTools?: string[];
  /** MCP server tools that can change something are blocked until approved. */
  externalTools?: boolean;
}): string {
  const agentActions = input.actions.filter((a) => ACTION_PROMPT[a]);
  const lines: string[] = [];
  if (agentActions.length > 0) {
    const file = `${input.workspacePath.replace(/\/+$/, "")}/${APPROVAL_REQUESTS_FILE}`;
    lines.push(
      "The user's approval rules say you must get their go-ahead before you:",
      ...agentActions.map((a) => `- ${ACTION_PROMPT[a]} (\`${a}\`)`),
      "",
      "Never do these without approval, and don't work around the rule (another tool, a script, a scheduled post). Instead:",
      "1. Prepare everything first: the exact text, recipients/account and attachments.",
      `2. Write \`${file}\` (outside every repo, so it's never committed) as a JSON array, one entry per action:`,
      "   `[{\"action\": \"public_post\", \"summary\": \"Post the launch announcement to Instagram @acme\", \"target\": \"Instagram @acme\", \"details\": \"<the exact post text, links and media>\"}]`",
      "   `summary` is one line saying what will happen; `details` is exactly what will be posted or sent.",
      "3. Finish the rest of your work and end your turn. The task pauses until the user decides.",
      "If it's approved, the next run tells you so: then do exactly what was approved, nothing more. If it's rejected, you're told the reason: don't do it, and adjust your work instead.",
    );
  }
  if (input.gatedTools && input.gatedTools.length > 0) {
    lines.push(
      "",
      `These tools are blocked until the user approves each call: ${input.gatedTools.map((t) => `\`${t}\``).join(", ")}. Calling one submits that exact call for approval and returns an error saying so — don't retry it; finish the rest of your work and end your turn. Once it's approved, call it again with exactly the same arguments.`,
    );
  }
  if (input.externalTools) {
    lines.push(
      "",
      "Tools of the connected MCP servers that can change something are blocked by the app until the user approves the exact call; read-only tools work as usual. When you need one, call it once with its final arguments: that submits it for approval and returns an error saying so. " +
        `Don't also describe that call in \`${APPROVAL_REQUESTS_FILE}\`, don't retry it and don't look for another way to do it. Finish the rest of your work and end your turn. Once it's approved you're given the exact arguments to call it with; an approval works for one call.`,
    );
  }
  if (input.protectedBranches && input.protectedBranches.length > 0) {
    lines.push(
      "",
      `Pushing to ${input.protectedBranches.join(", ")} needs the user's approval. The worker asks for it before it pushes your work, so just commit as usual — never push to these branches yourself.`,
    );
  }
  if (lines.length === 0) return "";
  return `## Actions that need the user's approval\n\n${lines.join("\n")}`.replace(/\n{3,}/g, "\n\n");
}

/** "## Approval decisions": what the user decided since the agent last heard, once. */
export function buildApprovalDecisionsPromptSection(decided: RequestRowLike[]): string {
  if (decided.length === 0) return "";
  const lines = decided.map((r) => {
    const note = r.decisionNote?.trim();
    if (r.status === "approved") {
      const how = r.phase === "during_run" && r.fingerprint.startsWith("tool:")
        ? "Call the tool again with exactly the same arguments."
        : r.phase === "during_run"
        ? "Go ahead and do exactly this now — the approved content, nothing more."
        : r.action === "use_secret"
        ? "You have that access in this run."
        : "";
      // A resumed run may be a new session that no longer has the call it asked for.
      const args = r.action === "external_tool" ? parsePayload<{ args?: unknown }>(r.payload).args : undefined;
      const exact = args !== undefined ? `\n  Arguments: \`\`${JSON.stringify(args)}\`\`` : "";
      return `- **Approved:** ${r.title}.${how ? ` ${how}` : ""}${note ? ` The user's note: ${note}` : ""}${exact}`;
    }
    const reason = note ? ` Reason: ${note}` : " No reason was given.";
    const after = r.action === "use_secret"
      ? " This run doesn't have that access; do what you can without it."
      : r.phase === "before_push"
      ? " Nothing was pushed. Address the reason; the worker asks again before it pushes."
      : " Don't do it. Adjust your work to the reason, and ask again only if the reason invites it.";
    return `- **Rejected:** ${r.title}.${reason}${after}`;
  });
  return `## Approval decisions\n\nThe user decided on what this task asked for:\n${lines.join("\n")}`;
}

// ---------------------------------------------------------------------------------------
// After a decision
// ---------------------------------------------------------------------------------------

/** What "Always allow this tool" on a request would allow: one tool, for its agent or every task. */
export interface AlwaysAllowTarget {
  /** "<server>/<tool>", never a pattern. */
  tool: string;
  scope: RuleScope;
  agentId: string | null;
}

/** The target of "Always allow this tool", or null when the request isn't a call to a nameable external tool. */
export function alwaysAllowTarget(r: { action: string; agentId: string | null; payload: unknown }): AlwaysAllowTarget | null {
  if (r.action !== "external_tool") return null;
  const p = (typeof r.payload === "string" ? parsePayload(r.payload) : r.payload ?? {}) as { server?: unknown; tool?: unknown };
  if (typeof p.server !== "string" || typeof p.tool !== "string") return null;
  const tool = `${p.server}/${p.tool}`;
  // The server picks its tools' names: one with a "*" would turn into a rule for more than this tool.
  if (tool.includes("*") || !normalizeRuleConfig("external_tool", "allow", { tools: [tool] }).ok) return null;
  return { tool, scope: r.agentId ? "agent" : "global", agentId: r.agentId };
}

export type DecisionOutcome =
  | { kind: "wait" }
  | { kind: "cancel"; reason: string }
  | { kind: "requeue"; bumpRetry: boolean };

/**
 * What happens to the task once a request is decided, given every request of the parking it
 * belongs to (the ones still pending and those just decided). A rejected cost gate cancels the
 * task; otherwise it waits for the rest, then re-queues — reusing the workspace (retry bumped)
 * unless every request was asked before the run started.
 */
export function outcomeAfterDecision(batch: Pick<RequestRowLike, "action" | "phase" | "status" | "decisionNote">[]): DecisionOutcome {
  const rejectedCost = batch.find((r) => r.action === "cost_over" && r.status === "rejected");
  if (rejectedCost) {
    return { kind: "cancel", reason: `Cancelled: the cost approval was rejected${rejectedCost.decisionNote ? ` — ${rejectedCost.decisionNote}` : ""}.` };
  }
  if (batch.some((r) => r.status === "pending")) return { kind: "wait" };
  return { kind: "requeue", bumpRetry: batch.some((r) => r.phase !== "before_run") };
}

/** Past tense for the log / API ("Approved", "Rejected"). */
export function decisionWord(status: string): string {
  return status === "approved" ? "Approved" : status === "rejected" ? "Rejected" : status === "cancelled" ? "Cancelled" : "Pending";
}
