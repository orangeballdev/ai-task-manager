// The branch settings beside an agent's repositories on the create and edit screens
// (src/app/agents/RepoBranchFields.tsx). Pure: which repositories typed into the form can carry
// settings, what each unset field falls back to, and what the form sends.
//
// The form sends settings only for a repository whose settings were changed in it, so saving
// something else never overwrites a branch set over the API meanwhile. A cleared field is sent as
// null (back to the repository's default). The rules for the values live in task-branches.ts.
import { matchRepos, type CatalogRepo } from "./agent-repos";
import { normalizeScope } from "./git-urls";
import {
  branchPreview,
  describeDestination,
  resolveGitFields,
  resolveTaskBranches,
  type BranchPreview,
  type RepoBranchSettings,
  type RepoGitDefaults,
  type RepoGitMode,
} from "./task-branches";

/** One repository's settings as edited; "" = not set. */
export interface RepoSettingsDraft {
  baseBranch: string;
  afterCompletion: RepoGitMode | "";
  targetBranch: string;
}

/** Drafts by repository (FormRepo.key). */
export type RepoSettingsDrafts = Record<string, RepoSettingsDraft>;

export const EMPTY_REPO_SETTINGS: RepoSettingsDraft = { baseBranch: "", afterCompletion: "", targetBranch: "" };

/** A repository named in the form's text field that settings can be given for. */
export interface FormRepo {
  key: string;
  name: string;
  url: string;
}

export function splitRepos(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/** The repository a typed name or URL stands for; null for a name that isn't known (yet). */
function repoOf(token: string, catalog: CatalogRepo[]): FormRepo | null {
  const match = matchRepos([token], catalog).repos[0];
  if (match) return { key: normalizeScope(match.url), name: match.alias, url: match.url };
  if (!token.includes(":") && !token.startsWith("/")) return null;
  const key = normalizeScope(token);
  return key ? { key, name: key.split("/").slice(-2).join("/"), url: token } : null;
}

/** The repositories to show settings for, in the order they were typed. */
export function formRepos(text: string, catalog: CatalogRepo[]): FormRepo[] {
  const byKey = new Map<string, FormRepo>();
  for (const token of splitRepos(text)) {
    const repo = repoOf(token, catalog);
    if (repo && !byKey.has(repo.key)) byKey.set(repo.key, repo);
  }
  return [...byKey.values()];
}

/** The drafts an agent's form opens with. The first entry of a repository counts, as when a task is created. */
export function draftsOf(repos: ({ url: string } & RepoBranchSettings)[]): RepoSettingsDrafts {
  const drafts: RepoSettingsDrafts = {};
  for (const r of repos) {
    drafts[normalizeScope(r.url)] ??= { baseBranch: r.baseBranch ?? "", afterCompletion: r.afterCompletion ?? "", targetBranch: r.targetBranch ?? "" };
  }
  return drafts;
}

export interface RepoFormState {
  text: string;
  drafts: RepoSettingsDrafts;
}

export type RepoEntry = string | { url: string; alias?: string; baseBranch?: string | null; afterCompletion?: RepoGitMode | null; targetBranch?: string | null };

/** The settings to send for a repository; undefined when nothing about them was changed. */
function changedSettings(before: RepoSettingsDraft, after: RepoSettingsDraft) {
  // A target typed and then hidden by another mode isn't a change, and isn't sent.
  const effective = (d: RepoSettingsDraft) => [d.baseBranch.trim(), d.afterCompletion, d.afterCompletion === "target" ? d.targetBranch.trim() : ""];
  const [baseBranch, afterCompletion, targetBranch] = effective(after);
  if (effective(before).join("\n") === [baseBranch, afterCompletion, targetBranch].join("\n")) return undefined;
  return {
    baseBranch: baseBranch || null,
    afterCompletion: after.afterCompletion || null,
    // Sent empty too, so the server says a target branch is needed.
    ...(after.afterCompletion === "target" && { targetBranch: targetBranch || null }),
  };
}

/**
 * The `repos` of the create or update request, or undefined when neither the list nor any
 * repository's settings changed. `current` = the agent's stored repositories: one that stays keeps its alias.
 */
export function repoEntries(
  before: RepoFormState,
  after: RepoFormState,
  catalog: CatalogRepo[],
  current: CatalogRepo[] = [],
): RepoEntry[] | undefined {
  const left = [...current];
  let changed = before.text !== after.text;
  const entries = splitRepos(after.text).map((token): RepoEntry => {
    const at = left.findIndex((r) => r.url === token);
    const kept = at >= 0 ? left.splice(at, 1)[0] : null;
    const repo = repoOf(token, catalog);
    const settings = repo && changedSettings(before.drafts[repo.key] ?? EMPTY_REPO_SETTINGS, after.drafts[repo.key] ?? EMPTY_REPO_SETTINGS);
    if (settings) changed = true;
    if (kept) return { url: kept.url, alias: kept.alias, ...settings };
    return settings ? { url: repo.url, ...(repo.url !== token && { alias: repo.name }), ...settings } : token;
  });
  return changed ? entries : undefined;
}

export interface RepoSettingsView {
  /** What an unset field falls back to: the saved repository's default, else the one from Settings → Git. */
  inherited: { baseBranch: string; destination: string; fromRepository: { baseBranch: boolean; destination: boolean } };
  /** What a task of this agent gets with the settings as edited; null while a target branch is missing. */
  preview: BranchPreview | null;
}

export function repoSettingsView(repo: FormRepo, draft: RepoSettingsDraft, saved: RepoGitDefaults[], defaultBranch: string): RepoSettingsView {
  const own = saved.filter((r) => normalizeScope(r.url) === repo.key).at(-1);
  const targetBranch = draft.targetBranch.trim();
  const settings: RepoBranchSettings = {
    ...(draft.baseBranch.trim() && { baseBranch: draft.baseBranch.trim() }),
    ...(draft.afterCompletion && { afterCompletion: draft.afterCompletion }),
    ...(draft.afterCompletion === "target" && targetBranch && { targetBranch }),
  };
  const resolved = resolveTaskBranches({
    repos: [{ url: repo.url, alias: repo.name }],
    agent: { name: "", repos: [{ url: repo.url, ...settings }] },
    saved,
  });
  return {
    inherited: {
      baseBranch: own?.defaultBranch?.trim() || defaultBranch,
      destination: describeDestination(resolveGitFields({}, own?.defaultGitMode, own?.defaultTargetBranch), defaultBranch),
      fromRepository: { baseBranch: Boolean(own?.defaultBranch?.trim()), destination: Boolean(own?.defaultGitMode) },
    },
    preview: draft.afterCompletion === "target" && !targetBranch ? null : branchPreview(resolved, { defaultBranch, pushes: true }),
  };
}

/** The preview in one or two sentences, under a repository's settings. */
export function previewSentence(p: BranchPreview): string {
  const [repo] = p.repos;
  const destination = p.destination?.label ?? "Nothing is pushed";
  const start = repo.startsFrom === repo.baseBranch
    ? `Its tasks start from ${repo.startsFrom}.`
    : `Its tasks start from ${repo.startsFrom}, the branch they push to; only its planning reads ${repo.baseBranch}.`;
  return `${start} When finished: ${destination.charAt(0).toLowerCase()}${destination.slice(1)}.`;
}
