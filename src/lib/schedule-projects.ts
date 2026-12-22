// Which project a recurring task belongs to, for grouping the scheduled tasks page. Pure,
// unit-tested in src/lib/__tests__/schedule-projects.test.ts; the page's loader
// (src/lib/recurring-schedules-store.ts) supplies saved repositories and agents' repos.
//
// A task's project is its first repository, named after the saved repository when there is
// one (so renaming a saved repo renames its group) and otherwise after the task's own alias.
// A task without repositories uses its owning agent's first repository; otherwise it has no
// project. No schema change: everything comes from data the task already has.
import { normalizeScope } from "./git-urls";

export const NO_PROJECT_KEY = "none";
export const NO_PROJECT_NAME = "No project";

export interface ScheduleProject {
  /** Stable key: the normalised repository URL, or NO_PROJECT_KEY. */
  key: string;
  name: string;
}

export interface ProjectRepo {
  url: string;
  alias: string;
}

export interface ProjectInput {
  repos: ProjectRepo[];
  agentId?: string | null;
}

function aliasFromUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").split(/[/:]/).pop()?.replace(/\.git$/, "") || "repo";
}

/**
 * The project of one task. `savedRepos` are the saved repositories (their alias is the
 * display name); `agentRepos` maps an agent id to its configured repositories.
 */
export function projectForTask(
  task: ProjectInput,
  savedRepos: ProjectRepo[],
  agentRepos: Map<string, ProjectRepo[]> | Record<string, ProjectRepo[]> = new Map(),
): ScheduleProject {
  const fromAgent = (): ProjectRepo | undefined => {
    if (!task.agentId) return undefined;
    const list = agentRepos instanceof Map ? agentRepos.get(task.agentId) : agentRepos[task.agentId];
    return list?.find((r) => r.url.trim());
  };
  const repo = task.repos.find((r) => r.url.trim()) ?? fromAgent();
  if (!repo) return { key: NO_PROJECT_KEY, name: NO_PROJECT_NAME };
  const key = normalizeScope(repo.url);
  const saved = savedRepos.find((s) => normalizeScope(s.url) === key);
  const name = saved?.alias.trim() || repo.alias.trim() || aliasFromUrl(repo.url);
  return { key, name };
}

const PREFIX_SEPARATOR = /^\s*(?:[-–—:|·/›»]+\s*|\s+)/;

/**
 * The title without a leading project name ("ai-task-manager: Daily health check" → "Daily
 * health check"), for rows shown under that project's header. Matching ignores case and treats
 * "-", "_" and spaces alike; the title is returned unchanged when nothing meaningful remains.
 */
export function stripProjectPrefix(title: string, projectName: string): string {
  const name = projectName.trim();
  if (!name || name === NO_PROJECT_NAME) return title;
  const norm = (s: string) => s.toLowerCase().replace(/[-_\s]/g, " ");
  if (!norm(title).startsWith(norm(name))) return title;
  const rest = title.slice(name.length);
  // Only a whole-word match: "api" must not eat the start of "apiary checks".
  if (rest && !/^[\s\-–—:|·/›»[(]/.test(rest)) return title;
  const stripped = rest.replace(PREFIX_SEPARATOR, "").trim();
  if (!stripped || !/[\p{L}\p{N}]/u.test(stripped)) return title;
  return stripped;
}
