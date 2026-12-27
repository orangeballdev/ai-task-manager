// The DB side of task-branches.ts: loads the agent's repository settings and the saved
// repositories, then resolves. Every path that needs a task's base branches and destination
// (creating it, previewing an agent's planned task, editing it) comes through here.
import { prisma } from "./db";
import { parseStoredRepos } from "./agents";
import { getSavedRepos } from "./repos";
import { resolveTaskBranches, type AgentBranches, type GitChoice, type ResolvedTaskBranches } from "./task-branches";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** An Agent row (or null) as the resolver wants it. */
export function agentBranches(agent: { name: string; repos: string | null } | null | undefined): AgentBranches | null {
  return agent ? { name: agent.name, repos: parseStoredRepos(agent.repos) } : null;
}

export async function loadAgentBranches(agentId: string | null | undefined, db: Db = prisma): Promise<AgentBranches | null> {
  if (!agentId) return null;
  return agentBranches(await db.agent.findUnique({ where: { id: agentId }, select: { name: true, repos: true } }));
}

/** Base branch per repository and the task's destination, for a task of `agent` (null = no agent). */
export async function resolveBranchesForTask<T extends { url?: string | null; branch?: string | null }>(input: {
  repos: T[];
  choice?: GitChoice;
  agent: AgentBranches | null;
}): Promise<ResolvedTaskBranches<T>> {
  return resolveTaskBranches({ ...input, saved: input.repos.length > 0 ? await getSavedRepos() : [] });
}
