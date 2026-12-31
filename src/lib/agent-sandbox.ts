/**
 * What agents may reach on this machine. Pure half: which folders and ports are off limits.
 * agent-sandbox-runtime.ts starts processes under it, scripts/agent-sandbox.py applies it.
 *
 * The rule is by location, not by name: everything the app keeps is closed, wherever this
 * deployment put it, and only the current task's workspace, the home folder and temp are writable.
 */
import path from "path";

export type IsolationMode = "auto" | "required" | "off";

export interface SandboxPolicy {
  protect: string[];
  rw: string[];
  ro: string[];
  scopes: string[];
  ports: number[];
  scopesFromArgs?: boolean;
}

export interface AppLocations {
  /** The app's own folder(s). */
  appRoots: string[];
  dbPath: string;
  /** Other folders the app keeps data in (attachments, task files). */
  dataDirs: string[];
  /** Folders holding one sub folder per task or repo: only the one in use is open. */
  scopes: string[];
  /** Folders inside the protected ones that agents read: the Library and downloaded tools. */
  shared: string[];
  home: string;
  tmpDirs: string[];
}

type Env = Record<string, string | undefined>;

export const ISOLATION_VAR = "AI_TASK_MANAGER_AGENT_ISOLATION";
export const BLOCKED_PORTS_VAR = "AI_TASK_MANAGER_AGENT_BLOCKED_PORTS";

/**
 * SQL Server, Oracle, MySQL, Postgres (and its poolers), CouchDB, Redis, Cassandra, Elasticsearch,
 * Memcached, MongoDB. Landlock can't tell hosts apart, so a port is closed everywhere or nowhere.
 */
export const DATABASE_PORTS = [1433, 1521, 3306, 5432, 5433, 5984, 6379, 6380, 6432, 9042, 9200, 11211, 27017, 27018, 27019, 33060];

export const ISOLATION_PROMPT = [
  "## Limits of this environment",
  "You can write in your workspace, your home folder and the temp folder. The rest of the machine is read-only, and the Task Manager's own data and other tasks' workspaces are closed (\"Permission denied\").",
  "Connections to the usual database ports are refused, on every host. For tests, use a database file in the temp folder. These limits are intended: don't try to get around them, and say so in your result if they stop the work.",
].join("\n");

export function isolationMode(env: Env = process.env): IsolationMode {
  const value = env[ISOLATION_VAR]?.trim().toLowerCase();
  if (value === "off" || value === "required") return value;
  // A typo must not switch protection off.
  return "auto";
}

/** Unset = the usual database ports; `none` = nothing blocked; otherwise a comma-separated list. */
export function blockedPorts(env: Env = process.env): number[] {
  const value = env[BLOCKED_PORTS_VAR]?.trim();
  if (!value) return DATABASE_PORTS;
  if (value.toLowerCase() === "none") return [];
  const ports = value.split(/[\s,]+/).map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
  return ports.length ? [...new Set(ports)] : DATABASE_PORTS;
}

export function isInside(target: string, folder: string): boolean {
  const rel = path.relative(folder, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** `siblings` lists a folder's entries; only used when the database shares a folder with other things. */
export function protectedPaths(at: AppLocations, siblings: (dir: string) => string[]): string[] {
  const dbDir = path.dirname(at.dbPath);
  const sharesFolder = [...at.appRoots, at.home, ...at.tmpDirs].some((dir) => isInside(dir, dbDir));
  const dbName = path.basename(at.dbPath);
  const database = sharesFolder
    // Its journal files and copies, the backups and the encryption keys, but not the folder they're in.
    ? [
        ...["", "-wal", "-shm", "-journal"].map((suffix) => at.dbPath + suffix),
        path.join(dbDir, "backups"), path.join(dbDir, "vault.key"), path.join(dbDir, "connectors.key"),
        ...siblings(dbDir).filter((name) => name.startsWith(dbName)).map((name) => path.join(dbDir, name)),
      ]
    : [dbDir];
  const envFiles = at.appRoots.flatMap((root) => siblings(root).filter((name) => /^\.env(\.|$)/.test(name)).map((name) => path.join(root, name)));
  return [...new Set([...database, ...at.dataDirs, ...envFiles])];
}

/** `loginDirs`: the config folders of the CLI being started, which it keeps its session in. */
export function buildPolicy(at: AppLocations, opts: { siblings: (dir: string) => string[]; ports: number[]; writable?: string[]; loginDirs?: string[]; scopesFromArgs?: boolean }): SandboxPolicy {
  return {
    protect: protectedPaths(at, opts.siblings),
    rw: [...new Set([at.home, ...at.tmpDirs, "/dev", "/proc", ...(opts.loginDirs ?? []), ...(opts.writable ?? [])])],
    ro: at.shared,
    scopes: at.scopes,
    ports: opts.ports,
    ...(opts.scopesFromArgs ? { scopesFromArgs: true } : {}),
  };
}

/** For the file tools that run in the app's own process. Paths must be real (symlinks resolved). */
export function fileAccessProblem(target: string, cwd: string, write: boolean, policy: SandboxPolicy): string | null {
  const refused = `${target} belongs to the Task Manager or another task and is not available to agents.`;
  const scope = policy.scopes.find((dir) => isInside(target, dir));
  if (scope) {
    const own = path.join(scope, path.relative(scope, cwd).split(path.sep)[0]);
    return isInside(cwd, scope) && own !== scope && isInside(target, own) ? null : refused;
  }
  // The innermost rule wins, as in the launcher.
  const depth = (dirs: string[]) => Math.max(-1, ...dirs.filter((dir) => isInside(target, dir)).map((dir) => dir.length));
  const closed = depth(policy.protect);
  const writable = depth(policy.rw) > closed;
  if (writable) return null;
  if (closed >= 0 && depth(policy.ro) <= closed) return refused;
  return write ? `${target} is read-only for agents. Write inside the workspace instead.` : null;
}
