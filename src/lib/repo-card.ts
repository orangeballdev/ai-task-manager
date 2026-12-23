// A saved repository's card on the Repositories page: the editable draft, when it counts as
// unsaved, the save request and the card's open/collapsed state. Pure (the save takes the fetch
// to use), so the rules are unit-tested without a browser; the UI is RepositoriesClient.tsx.
//
//  - Only a save the server accepted collapses the card. A rejected or failed one changes
//    nothing: the card stays open with the user's edits.
//  - A reloaded list never overwrites a card that has unsaved edits.
import type { AdvancedOptionsValues } from "@/components/AdvancedOptions";
import type { TaskEffort } from "@/lib/effort";
import { DEFAULT_PRIORITY, normalizePriority, type TaskPriority } from "@/lib/priority";

export type GitMode = "branch" | "target" | "main" | "pr";

/** A repo as returned by GET /api/repos (only the fields the Repositories page needs). */
export interface RepoItem {
  url: string;
  alias: string;
  saved: boolean;
  defaultContext?: string;
  defaultPriority?: TaskPriority;
  defaultEffort?: TaskEffort;
  defaultCostBudget?: number;
  defaultAiProviderId?: string;
  defaultUseSmartProvider?: boolean;
  defaultModel?: string;
  defaultLabels?: string[];
  defaultCreateValidationTask?: boolean;
  defaultBranch?: string;
  defaultGitMode?: GitMode;
  defaultTargetBranch?: string;
  defaultAllowSubtasks?: boolean;
  defaultTeamId?: string;
  defaultWorkload?: string;
  maxConcurrentTasks?: number;
  memoryEnabled?: boolean;
}

/** Editable state of a repo's git defaults ("" mode = no default). */
export interface GitDefaultsValues {
  branch: string;
  gitMode: GitMode | "";
  targetBranch: string;
}

export const EMPTY_GIT_VALUES: GitDefaultsValues = { branch: "", gitMode: "", targetBranch: "" };

/** Everything "Save changes" saves, as edited in the form. */
export interface RepoDraft {
  alias: string;
  url: string;
  context: string;
  concurrency: string;
  advanced: AdvancedOptionsValues;
  git: GitDefaultsValues;
  /** "" = no default team. */
  teamId: string;
  /** "" = coding, the default. */
  workload: string;
}

/** An edit: only the changed fields, `advanced` and `git` included. */
export type RepoDraftPatch = Partial<Omit<RepoDraft, "advanced" | "git">> & {
  advanced?: Partial<AdvancedOptionsValues>;
  git?: Partial<GitDefaultsValues>;
};

export function deriveAlias(url: string): string {
  return url.split("/").pop()?.replace(/\.git$/, "") || "repo";
}

function toGitValues(repo: RepoItem): GitDefaultsValues {
  return {
    branch: repo.defaultBranch ?? "",
    gitMode: repo.defaultGitMode ?? "",
    targetBranch: repo.defaultTargetBranch ?? "",
  };
}

/**
 * Git defaults → /api/repos body. Like toDefaultsPayload, everything is
 * sent explicitly (null = clear) so clearing a default actually clears it.
 */
export function toGitPayload(v: GitDefaultsValues) {
  return {
    defaultBranch: v.branch.trim() || null,
    defaultGitMode: v.gitMode || null,
    defaultTargetBranch: v.gitMode === "target" ? v.targetBranch.trim() || null : null,
  };
}

/** Why these git defaults can't be saved, or null. */
export function gitDefaultsError(v: GitDefaultsValues): string | null {
  return v.gitMode === "target" && !v.targetBranch.trim()
    ? "Enter the branch to push to, or pick a different \"After task completes\" option"
    : null;
}

/** Text input value -> the number (or null to clear) the API expects. */
function parseConcurrency(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  const i = Math.floor(n);
  return i >= 1 ? i : null;
}

/** Repo preset → the shape the shared Advanced Options accordion edits. */
function toAdvancedValues(repo: RepoItem): AdvancedOptionsValues {
  return {
    priority: normalizePriority(repo.defaultPriority),
    effort: repo.defaultEffort ?? null,
    costBudget: repo.defaultCostBudget != null ? String(repo.defaultCostBudget) : "",
    aiProviderId: repo.defaultAiProviderId ?? null,
    useSmartProvider: repo.defaultUseSmartProvider ?? false,
    model: repo.defaultModel ?? null,
    labels: repo.defaultLabels ?? [],
    createValidationTask: repo.defaultCreateValidationTask ?? false,
    allowSubtasks: repo.defaultAllowSubtasks ?? false,
  };
}

/**
 * Accordion values → PATCH /api/repos body. Every field is sent explicitly
 * (null when unset) so clearing a default actually clears it — the API treats
 * an omitted key as "leave this one alone".
 */
function toDefaultsPayload(v: AdvancedOptionsValues) {
  return {
    // "Normal" is the system default, i.e. the same as having no override.
    defaultPriority: normalizePriority(v.priority) === DEFAULT_PRIORITY ? null : v.priority,
    defaultEffort: v.effort ?? null,
    defaultCostBudget: v.costBudget?.trim() ? v.costBudget.trim() : null,
    defaultAiProviderId: v.useSmartProvider ? null : (v.aiProviderId ?? null),
    defaultUseSmartProvider: Boolean(v.useSmartProvider),
    defaultModel: v.model?.trim() || null,
    defaultLabels: v.labels ?? [],
    defaultCreateValidationTask: Boolean(v.createValidationTask),
    defaultAllowSubtasks: Boolean(v.allowSubtasks),
  };
}

export function toRepoDraft(repo: RepoItem): RepoDraft {
  return {
    alias: repo.alias,
    url: repo.url,
    context: repo.defaultContext ?? "",
    concurrency: repo.maxConcurrentTasks != null ? String(repo.maxConcurrentTasks) : "",
    advanced: toAdvancedValues(repo),
    git: toGitValues(repo),
    teamId: repo.defaultTeamId ?? "",
    workload: repo.defaultWorkload ?? "",
  };
}

/** Whether the draft has edits that aren't saved on `repo`. */
export function isRepoDraftDirty(draft: RepoDraft, repo: RepoItem): boolean {
  return (
    draft.alias !== repo.alias ||
    draft.url.trim() !== repo.url ||
    draft.context !== (repo.defaultContext ?? "") ||
    parseConcurrency(draft.concurrency) !== (repo.maxConcurrentTasks ?? null) ||
    draft.teamId !== (repo.defaultTeamId ?? "") ||
    draft.workload !== (repo.defaultWorkload ?? "") ||
    JSON.stringify(toDefaultsPayload(draft.advanced)) !== JSON.stringify(toDefaultsPayload(toAdvancedValues(repo))) ||
    JSON.stringify(toGitPayload(draft.git)) !== JSON.stringify(toGitPayload(toGitValues(repo)))
  );
}

// ── The card's state ─────────────────────────────────────────────────────────────────────

export interface RepoCardState {
  open: boolean;
  draft: RepoDraft;
  /** The repo the draft was last synced with, to notice a reloaded one. */
  repo: RepoItem;
}

export type RepoCardAction =
  | { type: "toggle" }
  | { type: "edit"; patch: RepoDraftPatch }
  | { type: "discard" }
  /** The page has a new copy of this repo (the list was reloaded or updated). */
  | { type: "sync"; repo: RepoItem }
  /** The server accepted the save; `repo` is what it stored. */
  | { type: "saved"; repo: RepoItem };

export function initRepoCard(repo: RepoItem): RepoCardState {
  return { open: false, draft: toRepoDraft(repo), repo };
}

export function repoCardReducer(state: RepoCardState, action: RepoCardAction): RepoCardState {
  switch (action.type) {
    case "toggle":
      return { ...state, open: !state.open };
    case "edit": {
      const { advanced, git, ...rest } = action.patch;
      return {
        ...state,
        draft: {
          ...state.draft,
          ...rest,
          advanced: { ...state.draft.advanced, ...advanced },
          git: { ...state.draft.git, ...git },
        },
      };
    }
    case "discard":
      return { ...state, draft: toRepoDraft(state.repo) };
    case "sync":
      return {
        ...state,
        repo: action.repo,
        draft: isRepoDraftDirty(state.draft, state.repo) ? state.draft : toRepoDraft(action.repo),
      };
    case "saved":
      return { open: false, draft: toRepoDraft(action.repo), repo: action.repo };
  }
}

// ── Saving ───────────────────────────────────────────────────────────────────────────────

export type SaveRepoResult = { ok: true; repo: RepoItem } | { ok: false; error: string };

/** An API repo → a RepoItem: PATCH sends unset settings as null, the list leaves them out. */
function savedRepoItem(repo: Record<string, unknown>): RepoItem {
  const set = Object.fromEntries(Object.entries(repo).filter(([, v]) => v !== null));
  return { ...set, saved: true } as unknown as RepoItem;
}

/** Validates and saves the draft. Never throws: a dropped connection is an error like any other. */
export async function saveRepoDraft(repo: RepoItem, draft: RepoDraft, fetchFn: typeof fetch): Promise<SaveRepoResult> {
  const url = draft.url.trim();
  if (!url) return { ok: false, error: "Clone URL can't be empty" };
  const gitError = gitDefaultsError(draft.git);
  if (gitError) return { ok: false, error: gitError };
  try {
    const res = await fetchFn("/api/repos", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: repo.url,
        // Only sent when actually changed, so the API can tell "amend the
        // clone URL" apart from "leave it as-is".
        newUrl: url !== repo.url ? url : undefined,
        alias: draft.alias.trim() || deriveAlias(url),
        defaultContext: draft.context,
        // null clears the cap (back to "only the global limit applies").
        maxConcurrentTasks: parseConcurrency(draft.concurrency),
        ...toDefaultsPayload(draft.advanced),
        ...toGitPayload(draft.git),
        // null clears it (tasks run as a single agent).
        defaultTeamId: draft.teamId || null,
        // null clears it (tasks for this repo are coding tasks unless they say otherwise).
        defaultWorkload: draft.workload || null,
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      const fallback = res.status === 409 ? "Another saved repository already uses that clone URL" : "Failed to save";
      return { ok: false, error: body?.error || fallback };
    }
    const body = (await res.json()) as { repo: Record<string, unknown> };
    return { ok: true, repo: savedRepoItem(body.repo) };
  } catch {
    return { ok: false, error: "Failed to save. Check your connection and try again." };
  }
}

/** The list after a save: that repo replaced in place, every other entry the same object. */
export function replaceSavedRepo(repos: RepoItem[], previousUrl: string, saved: RepoItem): RepoItem[] {
  return repos.map((r) => (r.saved && r.url === previousUrl ? saved : r));
}

/** The page's filter box: does the name or clone URL contain the query? */
export function matchesRepoQuery(repo: Pick<RepoItem, "alias" | "url">, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || repo.alias.toLowerCase().includes(q) || repo.url.toLowerCase().includes(q);
}
