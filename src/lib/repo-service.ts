// Saved-repository mutations shared by every entry point: the Repositories page's
// internal /api/repos route, the public /api/v1/repos route and the MCP repository
// tools (list/add/update/remove_repository). All three go through here so they
// validate, match and fail the same way; storage and normalisation stay in
// src/lib/repos.ts.
//
// Repos are identified by URL. A lookup tries the exact stored URL first and then
// the normalised scope (normalizeScope()), so the SSH and HTTPS forms of one repo
// find the same preset — and adding a repo that's already saved in the other form
// is a duplicate.
import { CONNECTORS_ENABLED } from "@/lib/connectors/registry";
import { normalizeScope } from "./git-urls";
import { normalizeEffortChoice } from "./effort";
import { isTaskPriority } from "./priority";
import {
  DuplicateRepoUrlError,
  REPO_GIT_MODES,
  REPO_SETTING_KEYS,
  deriveAlias,
  getSavedRepos,
  isRepoGitMode,
  normalizeMaxConcurrentTasks,
  removeSavedRepo,
  upsertSavedRepo,
  type RepoSettingsInput,
  type SavedRepo,
} from "./repos";
import { isKnownWorkload } from "../plugins/registry";
import { prisma } from "./db";
import { defaultTeamForNewRepo } from "./repo-new-defaults";
import {
  RECENT_REPO_DAYS,
  RECENT_REPO_LIMIT,
  buildRecentRepositories,
  type RecentRepository,
} from "./recent-repos";

export type RepoServiceErrorCode = "invalid_request" | "repo_exists" | "repo_not_found";

export type RepoServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409; code: RepoServiceErrorCode; message: string };

function fail(status: 400 | 404 | 409, code: RepoServiceErrorCode, message: string): RepoServiceResult<never> {
  return { ok: false, status, code, message };
}

/**
 * A saved repo as returned to API and MCP clients: every setting key is present,
 * `null` when the repo has no value for it, so a client can read a repo, change
 * a field and send it straight back to update.
 */
export type PublicSavedRepo = { url: string; alias: string } & {
  [K in Exclude<(typeof REPO_SETTING_KEYS)[number], "memoryEnabled">]: NonNullable<SavedRepo[K]> | null;
} & {
  /** Repo memory on/off — always a boolean (on unless switched off). */
  memoryEnabled: boolean;
};

export function serializeSavedRepo(repo: SavedRepo): PublicSavedRepo {
  const out: Record<string, unknown> = { url: repo.url, alias: repo.alias };
  for (const key of REPO_SETTING_KEYS) out[key] = repo[key] ?? null;
  // On unless switched off — always a boolean, never null.
  out.memoryEnabled = repo.memoryEnabled !== false;
  return out as PublicSavedRepo;
}

/**
 * The saved repo a caller means by `url`: the exact stored URL, else the one with
 * the same normalised scope (SSH vs HTTPS, trailing `.git`, host casing).
 */
export function findSavedRepo(repos: SavedRepo[], url: string): SavedRepo | undefined {
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  const exact = repos.find((r) => r.url === trimmed);
  if (exact) return exact;
  const scope = normalizeScope(trimmed);
  return repos.find((r) => normalizeScope(r.url) === scope);
}

/**
 * Per-repo settings that no longer exist: connectors, proposing work and guardrails belong to
 * agents (and connectors to tasks / workload defaults), not to repositories. A request that
 * still sends one gets a 400 that says so. Stored presets that still carry them are read fine
 * — sanitize() in repos.ts drops unknown keys, and the next save removes them for good.
 */
export const REMOVED_REPO_SETTINGS: Record<string, string> = {
  defaultConnectors: CONNECTORS_ENABLED
    ? "Repositories no longer have default connectors — pick connectors on the task, on its agent, or as the workload's default."
    : "Repositories no longer have default connectors, and connectors are currently switched off.",
  suggestionsEnabled: "Repositories no longer have suggested-task scans — create an agent (Agents) to propose work for a repo.",
  suggestionsSchedule: "Repositories no longer have suggested-task scans — an agent's schedule decides when it proposes work.",
  suggestionsMaxProposals: "Repositories no longer have suggested-task scans — an agent's budgets limit what it proposes.",
};

/** The error for the first removed setting the body sends (any value, even null), or null. */
export function removedRepoSettingError(body: Record<string, unknown>): string | null {
  for (const [key, why] of Object.entries(REMOVED_REPO_SETTINGS)) {
    if (body[key] !== undefined) return `'${key}' isn't a repository setting any more. ${why}`;
  }
  return null;
}

const STRING_KEYS = new Set([
  "defaultContext", "defaultAiProviderId", "defaultModel", "defaultBranch", "defaultTargetBranch", "defaultTeamId",
]);
const FLAG_KEYS = new Set(["defaultUseSmartProvider", "defaultCreateValidationTask", "defaultAllowSubtasks", "memoryEnabled"]);
const BUDGET_KEYS = new Set(["defaultCostBudget", "defaultTokenBudget"]);

/**
 * Validate the per-repo settings in a request body. Keys left out stay `undefined`
 * ("leave unchanged"); `null` and `""` pass through and clear the stored value
 * (the tri-state convention of {@link RepoSettingsInput}). Anything else must be a
 * valid value — unlike the storage layer, which silently drops bad values, a
 * caller gets told what's wrong. Unknown keys are ignored, except the settings that were
 * removed from repositories ({@link REMOVED_REPO_SETTINGS}), which are refused with a pointer
 * to where they live now, so a caller doesn't think it set something that has no effect.
 */
export function parseRepoSettingsInput(body: Record<string, unknown>): { ok: true; value: RepoSettingsInput } | { ok: false; message: string } {
  const removed = removedRepoSettingError(body);
  if (removed) return { ok: false, message: removed };
  const out: Record<string, unknown> = {};
  for (const key of REPO_SETTING_KEYS) {
    const v = body[key];
    if (v === undefined) continue;
    if (v === null || v === "") {
      out[key] = null;
      continue;
    }
    let error: string | null = null;
    if (STRING_KEYS.has(key)) {
      if (typeof v !== "string") error = "must be a string";
    } else if (FLAG_KEYS.has(key)) {
      if (typeof v !== "boolean") error = "must be true or false";
    } else if (BUDGET_KEYS.has(key)) {
      const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
      if (!Number.isFinite(n) || n <= 0) error = "must be a positive number";
    } else if (key === "maxConcurrentTasks") {
      if ((typeof v !== "number" && typeof v !== "string") || normalizeMaxConcurrentTasks(v) === undefined) {
        error = "must be a whole number of at least 1";
      }
    } else if (key === "defaultPriority") {
      if (!isTaskPriority(v)) error = "must be one of: low, normal, high, urgent";
    } else if (key === "defaultEffort") {
      if (!normalizeEffortChoice(v)) error = "must be one of: low, medium, high, xhigh, max, smart";
    } else if (key === "defaultGitMode") {
      if (!isRepoGitMode(v)) error = `must be one of: ${REPO_GIT_MODES.join(", ")}`;
    } else if (key === "defaultLabels") {
      if (!Array.isArray(v) || !v.every((l) => typeof l === "string")) error = "must be a list of strings";
    } else if (key === "defaultWorkload") {
      if (!isKnownWorkload(v)) error = "must be a known workload id (e.g. coding, general, design, video)";
    }
    if (error) return { ok: false, message: `'${key}' ${error}.` };
    out[key] = v;
  }
  return { ok: true, value: out as RepoSettingsInput };
}

function readOptionalString(body: Record<string, unknown>, key: string): { ok: true; value: string | undefined } | { ok: false; message: string } {
  const v = body[key];
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v !== "string") return { ok: false, message: `'${key}' must be a string.` };
  return { ok: true, value: v.trim() || undefined };
}

/** "Push to a named branch" needs the branch; the storage layer would silently drop the mode otherwise. */
function checkTargetBranch(settings: RepoSettingsInput, existing?: SavedRepo): string | null {
  const mode = settings.defaultGitMode !== undefined ? settings.defaultGitMode : existing?.defaultGitMode;
  const branch = settings.defaultTargetBranch !== undefined ? settings.defaultTargetBranch : existing?.defaultTargetBranch;
  if (mode === "target" && !(typeof branch === "string" && branch.trim())) {
    return "'defaultTargetBranch' is required when defaultGitMode is 'target'.";
  }
  return null;
}

function duplicateMessage(existing: SavedRepo): string {
  return `Repository "${existing.url}" is already saved (alias "${existing.alias}").`;
}

export interface AddRepoInput {
  url?: unknown;
  alias?: unknown;
  [key: string]: unknown;
}

/**
 * Save a new repository. Fails with 409 when the repo is already saved — by
 * exact URL or as the same repo in another form (SSH vs HTTPS).
 */
export async function addRepository(body: AddRepoInput): Promise<RepoServiceResult<PublicSavedRepo>> {
  if (typeof body.url !== "string" || !body.url.trim()) return fail(400, "invalid_request", "'url' is required.");
  const url = body.url.trim();
  const alias = readOptionalString(body, "alias");
  if (!alias.ok) return fail(400, "invalid_request", alias.message);
  const settings = parseRepoSettingsInput(body);
  if (!settings.ok) return fail(400, "invalid_request", settings.message);
  const targetError = checkTargetBranch(settings.value);
  if (targetError) return fail(400, "invalid_request", targetError);

  const existing = findSavedRepo(await getSavedRepos(), url);
  if (existing) return fail(409, "repo_exists", duplicateMessage(existing));

  // Repository defaults are on by default: a repo saved without choosing a team runs
  // its tasks with the platform's default team (the seeded "Coder" team on fresh
  // installs). An explicit `defaultTeamId` — including null/"" for "no team" — wins.
  const defaultTeamId = defaultTeamForNewRepo(
    settings.value.defaultTeamId,
    settings.value.defaultWorkload,
    await prisma.team.findMany({ where: { isDefault: true }, select: { id: true, isDefault: true, workload: true } }),
  );

  // upsertSavedRepo derives the alias from the URL when none is given.
  const repos = await upsertSavedRepo({
    url,
    alias: alias.value,
    ...settings.value,
    ...(defaultTeamId && { defaultTeamId }),
  });
  const saved = repos.find((r) => r.url === url);
  return { ok: true, value: serializeSavedRepo(saved!) };
}

export interface UpdateRepoInput {
  url?: unknown;
  newUrl?: unknown;
  alias?: unknown;
  [key: string]: unknown;
}

/**
 * Partially update a saved repo, found by `url`. Keys left out are unchanged,
 * `null` clears one; `newUrl` changes the clone URL (409 if another saved repo
 * already uses it, in any form). 404 when no saved repo matches `url`.
 */
export async function updateRepository(body: UpdateRepoInput): Promise<RepoServiceResult<PublicSavedRepo>> {
  if (typeof body.url !== "string" || !body.url.trim()) return fail(400, "invalid_request", "'url' is required.");
  const newUrl = readOptionalString(body, "newUrl");
  if (!newUrl.ok) return fail(400, "invalid_request", newUrl.message);
  // A null/blank alias means "back to the one derived from the URL".
  if (body.alias !== undefined && body.alias !== null && typeof body.alias !== "string") {
    return fail(400, "invalid_request", "'alias' must be a string.");
  }
  const settings = parseRepoSettingsInput(body);
  if (!settings.ok) return fail(400, "invalid_request", settings.message);

  const repos = await getSavedRepos();
  const existing = findSavedRepo(repos, body.url);
  if (!existing) {
    return fail(404, "repo_not_found", `No saved repository matches "${body.url.trim()}".`);
  }
  const targetError = checkTargetBranch(settings.value, existing);
  if (targetError) return fail(400, "invalid_request", targetError);

  const targetUrl = newUrl.value ?? existing.url;
  if (targetUrl !== existing.url) {
    const clash = findSavedRepo(repos.filter((r) => r !== existing), targetUrl);
    if (clash) {
      const err = new DuplicateRepoUrlError(clash.url);
      return fail(409, "repo_exists", `${err.message}. Remove it first or pick another URL.`);
    }
  }

  let alias: string | undefined;
  if (body.alias === null || (typeof body.alias === "string" && !body.alias.trim())) {
    // Blank alias: re-derive from the (possibly new) URL rather than keeping a stale one.
    alias = deriveAlias(targetUrl);
  } else if (typeof body.alias === "string") {
    alias = body.alias.trim();
  }

  let updated: SavedRepo[];
  try {
    updated = await upsertSavedRepo({
      url: existing.url,
      newUrl: targetUrl !== existing.url ? targetUrl : undefined,
      alias,
      ...settings.value,
    });
  } catch (err) {
    if (err instanceof DuplicateRepoUrlError) return fail(409, "repo_exists", err.message);
    throw err;
  }
  const saved = updated.find((r) => r.url === targetUrl);
  return { ok: true, value: serializeSavedRepo(saved!) };
}

/**
 * Remove a saved repo (found by `url`, any form). Only the preset goes — task
 * history and the tasks that used the repo are untouched. 404 when none matches.
 */
export async function removeRepository(body: { url?: unknown }): Promise<RepoServiceResult<PublicSavedRepo>> {
  if (typeof body.url !== "string" || !body.url.trim()) return fail(400, "invalid_request", "'url' is required.");
  const existing = findSavedRepo(await getSavedRepos(), body.url);
  if (!existing) return fail(404, "repo_not_found", `No saved repository matches "${body.url.trim()}".`);
  await removeSavedRepo(existing.url);
  return { ok: true, value: serializeSavedRepo(existing) };
}

/** Every saved repo, serialised with all setting keys (null when unset). */
export async function listRepositories(): Promise<PublicSavedRepo[]> {
  return (await getSavedRepos()).map(serializeSavedRepo);
}

/** Task-repo rows scanned for recent use (newest tasks first), to keep the lookup cheap. */
const RECENT_REPO_SCAN_ROWS = 2000;

/**
 * Repositories used by tasks created in the last `days` days that aren't saved (matched by
 * normalised URL, so SSH/HTTPS forms and `.git` don't matter), most recently used first,
 * at most `limit`. They carry no per-repo defaults. Pass `savedUrls` when the caller has
 * already loaded the saved repos.
 */
export async function listRecentRepositories(
  opts: { savedUrls?: string[]; limit?: number; days?: number; now?: Date } = {},
): Promise<RecentRepository[]> {
  const days = opts.days ?? RECENT_REPO_DAYS;
  const since = new Date((opts.now ?? new Date()).getTime() - days * 24 * 60 * 60 * 1000);
  const savedUrls = opts.savedUrls ?? (await getSavedRepos()).map((r) => r.url);
  const rows: { url: string; alias: string; branch: string | null; task: { createdAt: Date } }[] =
    await prisma.taskRepo.findMany({
      where: { task: { createdAt: { gte: since } } },
      select: { url: true, alias: true, branch: true, task: { select: { createdAt: true } } },
      orderBy: { task: { createdAt: "desc" } },
      take: RECENT_REPO_SCAN_ROWS,
    });
  return buildRecentRepositories(
    rows.map((r) => ({ url: r.url, alias: r.alias, branch: r.branch, usedAt: r.task.createdAt })),
    savedUrls,
    opts.limit ?? RECENT_REPO_LIMIT,
  );
}
