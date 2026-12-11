// Defaults a newly saved repository starts with when the caller didn't choose them.
// Pure — the DB lookup lives in addRepository() (src/lib/repo-service.ts).

export interface TeamCandidate {
  id: string;
  isDefault: boolean;
  /** Workload the team is for; null/undefined = any workload. */
  workload?: string | null;
}

/**
 * The team a new repo should run its tasks with by default: the platform's default
 * team (seeded as "Coder" on fresh installs), as long as it fits the repo's workload
 * (an untagged team fits any; a repo with no workload counts as "coding", the
 * platform default). Returns undefined when there's no default team or it doesn't
 * fit — the repo then runs tasks as a single agent, as before.
 *
 * Only applies when the caller left `defaultTeamId` out (`undefined`); an explicit
 * value, including `null`/"" for "no team", always wins.
 */
export function defaultTeamForNewRepo(
  requestedTeamId: string | null | undefined,
  repoWorkload: string | null | undefined,
  teams: TeamCandidate[],
): string | undefined {
  if (requestedTeamId !== undefined) return undefined;
  const team = teams.find((t) => t.isDefault);
  if (!team) return undefined;
  const workload = repoWorkload || "coding";
  if (team.workload && team.workload !== workload) return undefined;
  return team.id;
}
