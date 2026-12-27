// Which branch a task starts from and where its finished work goes. Pure and client-safe, so the
// one rule is shared by every create path (createTaskFromInput() in task-actions.ts), by what an
// agent's planned task or proposal shows before it's approved, and by the agent form.
//
// Precedence, highest first:
//   1. the task's own value
//   2. the agent's setting for that repository (AgentRepo: baseBranch, afterCompletion, targetBranch)
//   3. the saved repository's default (Repositories page)
//   4. the system default (Settings → Git base branch; a new agent branch)
//
// The base branch is per repository. The destination is one choice per task: the first repository
// (in task order) with an agent setting decides it, else the first with a saved default. The
// agent's setting beats a saved default of any of the task's repositories, so an agent kept off
// a branch is never sent there by another repository's default.
import { normalizeScope } from "./git-urls";

/**
 * What happens to the agent's work once a task completes — the "After task
 * completes" section of the new-task form. Maps onto the Task columns as:
 *
 * - `branch` — push to a fresh agent branch (no PR)
 * - `target` — push to an existing, named branch (`targetBranch`)
 * - `main`   — push directly to the base branch (`pushToMain`)
 * - `pr`     — push to an agent branch and open a PR (`createPR`)
 */
export type RepoGitMode = "branch" | "target" | "main" | "pr";

export const REPO_GIT_MODES: readonly RepoGitMode[] = ["branch", "target", "main", "pr"];

export function isRepoGitMode(v: unknown): v is RepoGitMode {
  return typeof v === "string" && (REPO_GIT_MODES as readonly string[]).includes(v);
}

export interface GitFields {
  pushToMain: boolean;
  createPR: boolean;
  targetBranch: string | null;
}

/**
 * The Task columns a git mode stands for. `targetBranch` is only meaningful
 * (and only returned non-null) for `target`.
 */
export function gitFieldsForMode(mode: RepoGitMode, targetBranch?: string | null): GitFields {
  return {
    pushToMain: mode === "main",
    createPR: mode === "pr",
    targetBranch: mode === "target" ? targetBranch?.trim() || null : null,
  };
}

const MAX_BRANCH_NAME = 200;

/** Why git wouldn't accept `name` as a branch (git check-ref-format's rules), or null when it's fine. */
export function branchNameError(name: string): string | null {
  if (!name) return "it's empty";
  if (name.length > MAX_BRANCH_NAME) return `it's longer than ${MAX_BRANCH_NAME} characters`;
  if (/[\s\x00-\x1f\x7f]/.test(name)) return "it can't contain spaces";
  const bad = name.match(/[~^:?*[\]\\]/);
  if (bad) return `it can't contain '${bad[0]}'`;
  if (name.includes("..")) return "it can't contain '..'";
  if (name.includes("@{")) return "it can't contain '@{'";
  if (name === "@" || name === "HEAD") return "that name is reserved by git";
  if (name.startsWith("-")) return "it can't start with '-'";
  if (name.endsWith(".")) return "it can't end with '.'";
  const parts = name.split("/");
  if (parts.some((p) => !p)) return "it can't start or end with '/' or contain '//'";
  if (parts.some((p) => p.startsWith(".") || p.endsWith(".lock"))) return "no part of it can start with '.' or end with '.lock'";
  return null;
}

// ---------------------------------------------------------------------------------------
// An agent's settings for one repository
// ---------------------------------------------------------------------------------------

/** Unset fields are absent and mean "use the repository's saved default". */
export interface RepoBranchSettings {
  /** Branch the agent's runs clone. */
  baseBranch?: string;
  /** Where finished work goes. */
  afterCompletion?: RepoGitMode;
  /** The branch to push to; set exactly when afterCompletion is `target`. */
  targetBranch?: string;
}

export const BRANCH_SETTING_KEYS = ["baseBranch", "afterCompletion", "targetBranch"] as const;

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** The settings stored on an agent's repository entry; anything invalid is treated as unset. */
export function storedBranchSettings(entry: object): RepoBranchSettings {
  const e = entry as Record<string, unknown>;
  const name = (v: unknown) => (typeof v === "string" && v.trim() && !branchNameError(v.trim()) ? v.trim() : undefined);
  const baseBranch = name(e.baseBranch);
  const targetBranch = name(e.targetBranch);
  const mode = isRepoGitMode(e.afterCompletion) && (e.afterCompletion !== "target" || targetBranch) ? e.afterCompletion : undefined;
  return {
    ...(baseBranch && { baseBranch }),
    ...(mode && { afterCompletion: mode }),
    ...(mode === "target" && { targetBranch }),
  };
}

/** Whether an entry of an agent's `repos` input sets or clears any branch setting. */
export function touchesBranchSettings(entry: unknown): boolean {
  return !!entry && typeof entry === "object" && BRANCH_SETTING_KEYS.some((k) => (entry as Record<string, unknown>)[k] !== undefined);
}

/**
 * Applies an entry's branch settings on top of the stored ones: an omitted field keeps its value,
 * null (or "") clears it. A targetBranch on its own means afterCompletion `target`, as for a task.
 */
export function mergeBranchSettings(stored: RepoBranchSettings, entry: Record<string, unknown>, repo: string): Parsed<RepoBranchSettings> {
  const bad = (message: string): Parsed<never> => ({ ok: false, message: `Repository '${repo}': ${message}` });
  const branch = (key: "baseBranch" | "targetBranch"): Parsed<string | null | undefined> => {
    const v = entry[key];
    if (v === undefined) return { ok: true, value: undefined };
    if (v === null) return { ok: true, value: null };
    if (typeof v !== "string") return bad(`'${key}' must be a branch name, or null for the repository's default.`);
    const t = v.trim();
    if (!t) return { ok: true, value: null };
    const why = branchNameError(t);
    return why ? bad(`'${t}' isn't a valid branch name for '${key}': ${why}.`) : { ok: true, value: t };
  };

  const base = branch("baseBranch");
  if (!base.ok) return base;
  const target = branch("targetBranch");
  if (!target.ok) return target;
  const rawMode = entry.afterCompletion === "" ? null : entry.afterCompletion;
  if (rawMode !== undefined && rawMode !== null && !isRepoGitMode(rawMode)) {
    return bad(`'afterCompletion' must be one of ${REPO_GIT_MODES.join(", ")}, or null for the repository's default.`);
  }

  const mode = rawMode !== undefined ? rawMode : target.value ? "target" : stored.afterCompletion ?? null;
  if (target.value && mode !== "target") return bad("'targetBranch' only applies when afterCompletion is 'target'.");
  const nextTarget = mode === "target" ? (target.value !== undefined ? target.value : stored.targetBranch) : null;
  if (mode === "target" && !nextTarget) return bad("'targetBranch' is required when afterCompletion is 'target'.");
  const nextBase = base.value !== undefined ? base.value : stored.baseBranch;
  return {
    ok: true,
    value: {
      ...(nextBase && { baseBranch: nextBase }),
      ...(mode && { afterCompletion: mode }),
      ...(nextTarget && { targetBranch: nextTarget }),
    },
  };
}

// ---------------------------------------------------------------------------------------
// Resolving a task's branches
// ---------------------------------------------------------------------------------------

/** Where a resolved value came from. */
export type BranchSource = "task" | "agent" | "repository" | "system";

/** The caller's own choice. Setting any one of the three makes the whole choice. */
export interface GitChoice {
  pushToMain?: boolean | null;
  createPR?: boolean | null;
  targetBranch?: string | null;
}

/** The part of a saved repository (repos.ts SavedRepo) that matters here. */
export interface RepoGitDefaults {
  url: string;
  defaultBranch?: string;
  defaultGitMode?: RepoGitMode;
  defaultTargetBranch?: string;
}

/** The agent a task belongs to, with its repositories and their settings. */
export interface AgentBranches {
  name: string;
  repos: ({ url: string } & RepoBranchSettings)[];
}

/** Explicit branch, else the repo default, else null (= the global default from Settings → Git). */
export function resolveRepoBranch(branch: string | null | undefined, repoDefault: string | null | undefined): string | null {
  return (typeof branch === "string" && branch.trim()) || repoDefault?.trim() || null;
}

/** The "after task completes" columns: the caller's choice, else the default mode, else a new branch. */
export function resolveGitFields(choice: GitChoice, mode?: RepoGitMode | null, modeTarget?: string | null): GitFields {
  const chosen = choice.pushToMain !== undefined || choice.createPR !== undefined || choice.targetBranch !== undefined;
  if (!chosen && mode) return gitFieldsForMode(mode, modeTarget);
  return {
    pushToMain: Boolean(choice.pushToMain),
    createPR: Boolean(choice.createPR),
    targetBranch: (typeof choice.targetBranch === "string" && choice.targetBranch.trim()) || null,
  };
}

/** The columns that say an agent's setting chose a branch (TaskRepo). Null = nothing of an agent's. */
export interface BranchAgents {
  /** Name of the agent whose base branch setting this repository is cloned at. */
  branchAgent: string | null;
  /** Name of the agent whose target branch setting this repository is pushed to. */
  targetBranchAgent: string | null;
}

export interface ResolvedTaskBranches<T> {
  repos: (T & { branch: string | null; branchSource: BranchSource } & BranchAgents)[];
  git: GitFields;
  gitSource: BranchSource;
}

/** Resolves every repository's base branch and the task's destination (rules at the top of this file). */
export function resolveTaskBranches<T extends { url?: string | null; branch?: string | null }>(input: {
  repos: T[];
  choice?: GitChoice;
  agent?: AgentBranches | null;
  saved?: RepoGitDefaults[];
}): ResolvedTaskBranches<T> {
  const { repos, choice = {}, agent = null } = input;
  // The last saved entry of a repo wins, as in resolveRepoDefaults(). An agent may list a repo
  // twice under two aliases; its first entry counts.
  const savedByScope = new Map((input.saved ?? []).map((r) => [normalizeScope(r.url), r]));
  const agentByScope = new Map([...(agent?.repos ?? [])].reverse().map((r) => [normalizeScope(r.url), r]));
  const rows = repos.map((repo) => {
    const scope = repo.url ? normalizeScope(repo.url) : null;
    return { repo, own: scope ? agentByScope.get(scope) : undefined, saved: scope ? savedByScope.get(scope) : undefined };
  });

  const chosen = choice.pushToMain !== undefined || choice.createPR !== undefined || choice.targetBranch !== undefined;
  const byAgent = chosen ? undefined : rows.find((r) => r.own?.afterCompletion)?.own;
  const bySaved = chosen || byAgent ? undefined : rows.find((r) => r.saved?.defaultGitMode)?.saved;
  const git = resolveGitFields(
    choice,
    byAgent?.afterCompletion ?? bySaved?.defaultGitMode,
    byAgent ? byAgent.targetBranch : bySaved?.defaultTargetBranch,
  );

  return {
    git,
    gitSource: chosen ? "task" : byAgent ? "agent" : bySaved ? "repository" : "system",
    repos: rows.map(({ repo, own, saved }) => {
      const explicit = repo.branch?.trim();
      const branch = resolveRepoBranch(explicit, own?.baseBranch ?? saved?.defaultBranch);
      const branchSource: BranchSource = explicit ? "task" : own?.baseBranch ? "agent" : branch ? "repository" : "system";
      const agentTarget = Boolean(byAgent && git.targetBranch && own?.targetBranch === git.targetBranch);
      return {
        ...repo,
        branch,
        branchSource,
        branchAgent: branchSource === "agent" ? agent!.name : null,
        targetBranchAgent: agentTarget ? agent!.name : null,
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------
// Keeping the agent markers on a task's repositories
// ---------------------------------------------------------------------------------------

type StoredTaskRepo = { alias: string; url: string; branch?: string | null } & Partial<BranchAgents>;

/**
 * A task repository's columns for a copy of the task (a scheduled run, a validation task, a
 * subtask). `target: false` when the copy doesn't take over the target branch.
 */
export function copyTaskRepo(r: StoredTaskRepo, opts: { target?: boolean } = {}) {
  return {
    alias: r.alias,
    url: r.url,
    branch: r.branch || null,
    branchAgent: r.branch ? r.branchAgent ?? null : null,
    targetBranchAgent: opts.target === false ? null : r.targetBranchAgent ?? null,
  };
}

/**
 * The markers for a task's edited repository list: a repository keeps them while its branch (or
 * the task's target branch) is unchanged. A branch someone picked by hand is theirs, not the agent's.
 */
export function keepBranchAgents<T extends { url: string; branch: string | null }>(
  next: T[],
  current: StoredTaskRepo[],
  targetUnchanged: boolean,
): (T & BranchAgents)[] {
  return next.map((r) => {
    const was = current.find((c) => normalizeScope(c.url) === normalizeScope(r.url));
    return {
      ...r,
      branchAgent: was && r.branch && (was.branch || null) === r.branch ? was.branchAgent ?? null : null,
      targetBranchAgent: was && targetUnchanged ? was.targetBranchAgent ?? null : null,
    };
  });
}

/** A branch the run may not replace with another one, because an agent's settings name it. */
export interface RequiredBranch {
  branch: string;
  setting: "base branch" | "target branch";
  agent: string;
}

/** The branches of one task repository that must exist on its remote. `targetBranch` = the task's, null when it pushes nothing. */
export function requiredBranches(r: { branch?: string | null } & Partial<BranchAgents>, targetBranch: string | null): RequiredBranch[] {
  return [
    ...(r.branch && r.branchAgent ? [{ branch: r.branch, setting: "base branch" as const, agent: r.branchAgent }] : []),
    ...(targetBranch && r.targetBranchAgent ? [{ branch: targetBranch, setting: "target branch" as const, agent: r.targetBranchAgent }] : []),
  ];
}

export function missingBranchMessage(alias: string, b: RequiredBranch): string {
  return `Branch '${b.branch}' doesn't exist on the remote of ${alias}. It's the ${b.setting} set for this repository on the agent "${b.agent}". ` +
    "Create the branch and retry the task, or change the agent's settings (new tasks only: this one keeps its branches).";
}

// ---------------------------------------------------------------------------------------
// Showing the result
// ---------------------------------------------------------------------------------------

/** One phrase for where finished work goes, e.g. "Push to obistack-agent". `defaultBranch` = Settings → Git. */
export function describeDestination(git: GitFields, defaultBranch: string): string {
  if (git.targetBranch) return `Push to ${git.targetBranch}`;
  if (git.pushToMain) return `Push to ${defaultBranch}`;
  return git.createPR ? "New branch and a pull request" : "New branch";
}

/** An agent's own settings for a repository in a few words, e.g. "starts from x, finished work is pushed to x"; null when it has none. */
export function describeBranchSettings(s: RepoBranchSettings): string | null {
  const destination = !s.afterCompletion ? null
    : s.afterCompletion === "target" ? `finished work is pushed to ${s.targetBranch}`
    : s.afterCompletion === "main" ? "finished work is pushed to the default base branch"
    : s.afterCompletion === "pr" ? "finished work goes to a new branch with a pull request"
    : "finished work goes to a new branch";
  return [s.baseBranch && `starts from ${s.baseBranch}`, destination].filter(Boolean).join(", ") || null;
}

/** A task's branches as shown before it's approved (proposals, planned tasks). */
export interface BranchPreview {
  repos: {
    url: string;
    alias: string;
    /** The resolved base branch. */
    baseBranch: string;
    baseBranchSource: BranchSource;
    /** The branch the run really checks out: one that pushes to an existing branch works on that branch. */
    startsFrom: string;
  }[];
  /** Null when the task pushes nothing (no repository, or read-only output). */
  destination: { afterCompletion: RepoGitMode; targetBranch: string | null; label: string; source: BranchSource } | null;
}

export function gitModeOf(git: GitFields): RepoGitMode {
  if (git.targetBranch) return "target";
  if (git.pushToMain) return "main";
  return git.createPR ? "pr" : "branch";
}

export function branchPreview(
  resolved: ResolvedTaskBranches<{ url: string; alias: string }>,
  opts: { defaultBranch: string; pushes: boolean },
): BranchPreview {
  const { git } = resolved;
  // "main" pushes to the branch from Settings → Git, so it's named here too.
  const pushedTo = git.targetBranch ?? (git.pushToMain ? opts.defaultBranch : null);
  return {
    repos: resolved.repos.map((r) => {
      const baseBranch = r.branch ?? opts.defaultBranch;
      return { url: r.url, alias: r.alias, baseBranch, baseBranchSource: r.branchSource, startsFrom: (opts.pushes && pushedTo) || baseBranch };
    }),
    destination: opts.pushes && resolved.repos.length > 0
      ? {
          afterCompletion: gitModeOf(git),
          targetBranch: pushedTo,
          label: describeDestination(git, opts.defaultBranch),
          source: resolved.gitSource,
        }
      : null,
  };
}

const SOURCE_LABELS: Record<BranchSource, string> = {
  task: "set on the task",
  agent: "agent setting",
  repository: "repository default",
  system: "default",
};

/** One value of a preview as shown on an approval; `repo` is named only when there are several. */
export interface BranchLine {
  repo: string | null;
  text: string;
  source: string | null;
}

/** A preview in words, for the approval card and detail pane. */
export function branchPreviewText(p: BranchPreview): { startsFrom: BranchLine[]; destination: BranchLine } {
  return {
    startsFrom: p.repos.map((r) => ({
      repo: p.repos.length > 1 ? r.alias : null,
      text: r.startsFrom,
      // A run that works on the branch it pushes to starts there because of the destination.
      source: SOURCE_LABELS[r.startsFrom === r.baseBranch || !p.destination ? r.baseBranchSource : p.destination.source],
    })),
    destination: p.destination
      ? { repo: null, text: p.destination.label, source: SOURCE_LABELS[p.destination.source] }
      : { repo: null, text: "Nothing is pushed, it only reports back", source: null },
  };
}
