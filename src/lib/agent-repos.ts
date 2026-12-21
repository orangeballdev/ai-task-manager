// Automatic repositories for agents — pure half.
//
// An agent with no repositories set works them out itself, from the same list the assistant
// chat uses: the saved repositories plus recently used unsaved ones. Triage names the ones the
// planning run should read, and each task or proposal the run writes names its own. Only names
// from that list are accepted, never a URL the model made up.
import { normalizeScope } from "./git-urls";

export interface CatalogRepo {
  url: string;
  alias: string;
}

/** Most repositories listed in a cycle's summary. */
export const MAX_CATALOG_REPOS = 60;
/** Most repositories cloned for one planning run when they're picked automatically. */
export const MAX_PLANNING_REPOS = 5;

/** `acme-api` for `https://github.com/acme/api.git`. */
function ownerAndName(url: string): string {
  return normalizeScope(url).split("/").slice(-2).join("-");
}

/**
 * The repositories an agent may choose from, saved ones first, one entry per repo. Repos that
 * share a name are told apart by owner, so every alias is unique.
 */
export function buildRepoCatalog(saved: CatalogRepo[], recent: CatalogRepo[]): CatalogRepo[] {
  const byScope = new Map<string, CatalogRepo>();
  for (const r of [...saved, ...recent]) {
    const scope = normalizeScope(r.url);
    if (!byScope.has(scope)) byScope.set(scope, { url: r.url, alias: r.alias });
  }
  const repos = [...byScope.values()];
  const count = new Map<string, number>();
  for (const r of repos) count.set(r.alias.toLowerCase(), (count.get(r.alias.toLowerCase()) ?? 0) + 1);
  const used = new Set<string>();
  return repos.map((r) => {
    const base = count.get(r.alias.toLowerCase())! > 1 ? ownerAndName(r.url) : r.alias;
    let alias = base;
    for (let n = 2; used.has(alias.toLowerCase()); n++) alias = `${base}-${n}`;
    used.add(alias.toLowerCase());
    return { url: r.url, alias };
  });
}

/** Looks names up in the catalog: by alias (any case), URL (any form) or `owner/name`. */
export function matchRepos(names: string[], catalog: CatalogRepo[]): { repos: CatalogRepo[]; unknown: string[] } {
  const repos: CatalogRepo[] = [];
  const unknown: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const lower = name.toLowerCase();
    const scope = normalizeScope(name);
    const byPath = catalog.filter((r) => normalizeScope(r.url).toLowerCase().endsWith(`/${lower}`));
    const match =
      catalog.find((r) => r.alias.toLowerCase() === lower) ??
      catalog.find((r) => normalizeScope(r.url) === scope) ??
      (name.includes("/") && byPath.length === 1 ? byPath[0] : undefined);
    if (!match) unknown.push(name);
    else if (!repos.includes(match)) repos.push(match);
  }
  return { repos, unknown };
}

/** The catalog repos a text names as whole words, by alias or `owner/name`. */
export function mentionedRepos(text: string, catalog: CatalogRepo[]): CatalogRepo[] {
  const named = (name: string) =>
    new RegExp(`(^|[^\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(text);
  return catalog.filter((r) => named(r.alias) || named(normalizeScope(r.url).split("/").slice(-2).join("/")));
}

/**
 * Turns the repo names in a raw `.agent-actions.json` into catalog aliases, for an agent that
 * picks its own repositories. A task that names only unknown repos is dropped rather than run
 * without its code, along with the tasks chained to it. Unreadable input is returned unchanged
 * for parseAgentActions() to report.
 */
export function resolveActionRepos(raw: string, catalog: CatalogRepo[]): { raw: string; warnings: string[] } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { raw, warnings: [] };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { raw, warnings: [] };
  const d = data as Record<string, unknown>;
  const warnings: string[] = [];
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

  if (Array.isArray(d.tasks)) {
    let previousDropped = false;
    d.tasks = d.tasks.flatMap((t: unknown) => {
      if (!isObject(t)) return [t];
      const title = typeof t.title === "string" ? t.title : "untitled";
      if (previousDropped && t.dependsOnPrevious === true) {
        warnings.push(`Task "${title}" not created: it depends on a task that was not created`);
        return [];
      }
      previousDropped = false;
      const names = (Array.isArray(t.repos) ? t.repos : [t.repos]).filter((n): n is string => typeof n === "string" && !!n.trim());
      if (names.length === 0) return [t];
      const { repos, unknown } = matchRepos(names, catalog);
      if (repos.length === 0) {
        previousDropped = true;
        warnings.push(`Task "${title}" not created: unknown repositories ${unknown.join(", ")}`);
        return [];
      }
      if (unknown.length) warnings.push(`Task "${title}": unknown repositories ${unknown.join(", ")} ignored`);
      return [{ ...t, repos: repos.map((r) => r.alias) }];
    });
  }
  if (Array.isArray(d.proposals)) {
    d.proposals = d.proposals.map((p: unknown) => {
      if (!isObject(p) || typeof p.repo !== "string") return p;
      const [match] = matchRepos([p.repo], catalog).repos;
      return match ? { ...p, repo: match.alias } : p;
    });
  }
  return { raw: JSON.stringify(d), warnings };
}
