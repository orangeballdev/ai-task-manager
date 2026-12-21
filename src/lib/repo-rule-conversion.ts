// Repository-scoped approval rules were removed (rules are global or per agent now). This is
// the pure plan for converting the rules that still exist in a database, so no guardrail is
// silently weakened. Unit-tested in src/lib/__tests__/repo-rule-conversion.test.ts; applied once
// by src/lib/repo-settings-removal-runtime.ts. See docs/architecture/approval-rules.md.
//
// What happens to each old repository rule:
// - enabled "require" → an equivalent agent rule on every agent whose repos include that
//   repository, AND an equivalent global rule. A repository rule protected every task on the
//   repo, including tasks no agent owns, and a rule can't name a repo any more, so the global
//   rule is what keeps those tasks protected. It is broader (it applies to every task), which is
//   the safe direction; its note says where it came from, so the user can narrow or delete it.
//   The agent rules keep the agents protected if the user later deletes the broad global rule.
//   An equivalent enabled rule that already exists isn't duplicated, and several repository
//   rules with the same action and settings become one rule per target.
// - "allow" → dropped (it only exempted the repo from a broader rule; dropping it is stricter).
// - disabled → dropped (it protected nothing).
// - unknown action → dropped (nothing could enforce it).
// Every outcome is a line in the conversion log.
import {
  MAX_RULE_NOTE_CHARS,
  describeRule,
  isApprovalAction,
  normalizeRuleConfig,
  parseRuleConfig,
  type ApprovalAction,
  type RuleConfig,
} from "./approval-rules";
import { normalizeScope } from "./git-urls";

/** A row of the old scope. */
export interface LegacyRepoRule {
  id: string;
  scopeKey: string;
  repoUrl: string | null;
  action: string;
  effect: string;
  config: string;
  note: string | null;
  enabled: boolean;
  createdByUserId?: string | null;
}

export interface AgentWithRepos {
  id: string;
  name: string;
  /** Agent.repos: JSON [{ url, alias }]. */
  repos: string | null;
}

/** A global or agent rule that already exists. */
export interface ExistingRule {
  scope: string;
  agentId: string | null;
  action: string;
  effect: string;
  config: string;
  enabled: boolean;
}

export interface PlannedRule {
  scope: "global" | "agent";
  agentId: string | null;
  action: ApprovalAction;
  effect: "require";
  /** JSON, normalized. */
  config: string;
  note: string;
  enabled: true;
  createdByUserId: string | null;
  /** The repository rules it replaces. */
  fromRuleIds: string[];
}

export interface ConversionPlan {
  creates: PlannedRule[];
  /** One line per old rule, plus a summary. */
  log: string[];
}

function canonical(config: RuleConfig): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(config).sort()) {
    const v = (config as Record<string, unknown>)[key];
    sorted[key] = Array.isArray(v) ? [...v].map(String).sort() : v;
  }
  return JSON.stringify(sorted);
}

function keyOf(scope: string, agentId: string | null, action: string, config: RuleConfig): string {
  return `${scope}|${agentId ?? ""}|${action}|${canonical(config)}`;
}

/** The normalizeScope() keys of an agent's repos. */
export function agentRepoKeys(raw: string | null): string[] {
  try {
    const list = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list
      .map((r) => (r && typeof r === "object" && typeof (r as { url?: unknown }).url === "string" ? normalizeScope((r as { url: string }).url) : null))
      .filter((k): k is string => !!k);
  } catch {
    return [];
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function list(names: string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The plan for converting `legacy` repository rules. `repoNames` maps a normalizeScope() key to
 * a display name (the saved repo's alias); unknown keys show the URL.
 */
export function planRepoRuleConversion(
  legacy: LegacyRepoRule[],
  agents: AgentWithRepos[],
  existing: ExistingRule[],
  repoNames: Record<string, string> = {},
): ConversionPlan {
  const log: string[] = [];
  const covered = new Set(
    existing
      .filter((r) => r.enabled && r.effect === "require" && (r.scope === "global" || r.scope === "agent"))
      .map((r) => keyOf(r.scope, r.scope === "agent" ? r.agentId : null, r.action, parseRuleConfig(r.config))),
  );
  // Planned rules by key, with the repos they came from (for the note).
  const planned = new Map<string, { rule: Omit<PlannedRule, "note">; repos: string[]; originalNotes: string[] }>();
  const agentKeys = agents.map((a) => ({ ...a, keys: agentRepoKeys(a.repos) }));
  let converted = 0;
  let dropped = 0;

  const plan = (scope: "global" | "agent", agentId: string | null, rule: LegacyRepoRule, action: ApprovalAction, config: RuleConfig, repo: string): "new" | "merged" | "exists" => {
    const key = keyOf(scope, agentId, action, config);
    if (covered.has(key)) return "exists";
    const hit = planned.get(key);
    if (hit) {
      if (!hit.repos.includes(repo)) hit.repos.push(repo);
      if (rule.note && !hit.originalNotes.includes(rule.note)) hit.originalNotes.push(rule.note);
      hit.rule.fromRuleIds.push(rule.id);
      return "merged";
    }
    planned.set(key, {
      rule: { scope, agentId, action, effect: "require", config: JSON.stringify(config), enabled: true, createdByUserId: rule.createdByUserId ?? null, fromRuleIds: [rule.id] },
      repos: [repo],
      originalNotes: rule.note ? [rule.note] : [],
    });
    return "new";
  };

  for (const rule of legacy) {
    const key = rule.scopeKey || normalizeScope(rule.repoUrl);
    const repo = repoNames[key] ?? rule.repoUrl ?? key;
    const what = describeRule({ ...rule, scope: "repository", agentId: null }).replace(/^Rule:\s*/, "");
    const label = `Repository rule ${rule.id} (${repo}: ${what})`;
    if (!isApprovalAction(rule.action)) {
      log.push(`${label} — dropped: unknown action '${rule.action}'.`);
      dropped++;
      continue;
    }
    if (rule.effect === "allow") {
      log.push(`${label} — dropped: an allow rule only exempted this repository from a broader rule, so without it the broader rule applies.`);
      dropped++;
      continue;
    }
    if (!rule.enabled) {
      log.push(`${label} — dropped: it was switched off.`);
      dropped++;
      continue;
    }
    const norm = normalizeRuleConfig(rule.action, "require", rule.config);
    const config = norm.ok ? norm.value : parseRuleConfig(rule.config);
    const agentResults: string[] = [];
    for (const a of agentKeys.filter((x) => x.keys.includes(key))) {
      const r = plan("agent", a.id, rule, rule.action, config, repo);
      agentResults.push(r === "exists" ? `${a.name} (already had it)` : a.name);
    }
    const g = plan("global", null, rule, rule.action, config, repo);
    const parts = [
      agentResults.length ? `agent rule${agentResults.length === 1 ? "" : "s"} on ${list(agentResults)}` : "no agent works in this repository",
      g === "exists" ? "an equivalent global rule already existed" : "a global rule, so tasks no agent owns stay protected",
    ];
    log.push(`${label} — converted: ${parts.join("; ")}.`);
    converted++;
  }

  const creates: PlannedRule[] = [];
  for (const { rule, repos, originalNotes } of planned.values()) {
    const from = `Converted from the repository rule${repos.length === 1 ? "" : "s"} for ${list(repos)} (repository rules were removed).`;
    const scopeNote = rule.scope === "global"
      ? " It now applies to every task, not only that repository's — narrow it or delete it if that's too broad."
      : "";
    const orig = originalNotes.length ? ` Original note: ${originalNotes.join(" / ")}` : "";
    creates.push({ ...rule, note: clip(`${from}${scopeNote}${orig}`, MAX_RULE_NOTE_CHARS) });
  }
  if (legacy.length > 0) {
    log.push(`Converted ${converted} repository rule${converted === 1 ? "" : "s"} into ${creates.length} new rule${creates.length === 1 ? "" : "s"}; dropped ${dropped}.`);
  }
  return { creates, log };
}
