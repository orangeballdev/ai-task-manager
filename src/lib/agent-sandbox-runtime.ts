/**
 * Starts processes under the limits of agent-sandbox.ts. Use `spawnAgent()` instead of `spawn()`
 * for anything that runs an agent, a repo's code or an installer (guarded by agent-env.test.ts).
 */
import { execFileSync, spawn, type SpawnOptions } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { getAttachmentsDir } from "./attachments";
import { getDbPath } from "./db-path";
import { getSkillReposDir } from "./skill-repos-dir";
import { getTaskFilesDir } from "./task-files";
import { getToolsDir } from "./tools-dir";
import { getWorkspacesRoot } from "./workspace";
import { blockedPorts, buildPolicy, fileAccessProblem, isolationMode, ISOLATION_VAR, type AppLocations, type SandboxPolicy } from "./agent-sandbox";

type Env = Record<string, string | undefined>;

function appRoots(): string[] {
  const cwd = process.cwd();
  // The production server runs from .next/standalone inside the app's folder.
  const standalone = path.join(".next", "standalone");
  return cwd.endsWith(path.sep + standalone) ? [cwd, path.resolve(/*turbopackIgnore: true*/ cwd, "../..")] : [cwd];
}

function locations(): AppLocations {
  return {
    appRoots: appRoots(),
    dbPath: getDbPath(),
    dataDirs: [getAttachmentsDir(), getTaskFilesDir()],
    scopes: [getWorkspacesRoot(), getSkillReposDir()],
    shared: [path.join(getAttachmentsDir(), "library"), getToolsDir()],
    home: os.homedir(),
    tmpDirs: [...new Set([os.tmpdir(), "/tmp", "/var/tmp"])],
  };
}

function siblings(dir: string): string[] {
  try { return fs.readdirSync(/*turbopackIgnore: true*/ dir); } catch { return []; }
}

/** The real path of something that may not exist yet. */
function realPath(target: string): string {
  const full = path.resolve(/*turbopackIgnore: true*/ target);
  try { return fs.realpathSync(full); } catch { /* resolve its folder instead */ }
  const parent = path.dirname(full);
  return parent === full ? full : path.join(realPath(parent), path.basename(full));
}

function policyFor(env: Env, opts: { writable?: string[]; openNetwork?: boolean; scopesFromArgs?: boolean }): SandboxPolicy {
  return buildPolicy(locations(), {
    siblings,
    ports: opts.openNetwork ? [] : blockedPorts(),
    writable: opts.writable,
    loginDirs: [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME].filter((dir): dir is string => !!dir),
    scopesFromArgs: opts.scopesFromArgs,
  });
}

interface Launcher { python: string; script: string; git: string }
export interface IsolationStatus { active: boolean; mode: ReturnType<typeof isolationMode>; reason?: string }
let found: { launcher: Launcher | null; reason?: string } | undefined;

function findLauncher(): { launcher: Launcher | null; reason?: string } {
  if (found) return found;
  const fail = (reason: string) => (found = { launcher: null, reason });
  if (process.platform !== "linux") return fail("it needs Linux");
  const scripts = appRoots().map((root) => path.join(root, "scripts")).find((dir) => fs.existsSync(/*turbopackIgnore: true*/ path.join(dir, "agent-sandbox.py")));
  if (!scripts) return fail("scripts/agent-sandbox.py is missing");
  // A fixed path: the PATH may start with folders of downloaded tools.
  const python = ["/usr/bin/python3", "/usr/local/bin/python3"].find((file) => fs.existsSync(file));
  if (!python) return fail("python3 is not installed");
  const script = path.join(scripts, "agent-sandbox.py");
  try {
    execFileSync(python, ["-I", script, "--check"], { timeout: 10_000, stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv });
  } catch (err) {
    const detail = String((err as { stderr?: Buffer }).stderr ?? "").trim().replace(/^Agent isolation: /, "");
    return fail(`the kernel doesn't support it (Landlock, Linux 5.19 or later)${detail ? `: ${detail}` : ""}`);
  }
  return (found = { launcher: { python, script, git: path.join(scripts, "agent-git.sh") } });
}

export function isolationStatus(): IsolationStatus {
  const mode = isolationMode();
  if (mode === "off") return { active: false, mode, reason: `${ISOLATION_VAR} is off` };
  const { launcher, reason } = findLauncher();
  return launcher ? { active: true, mode } : { active: false, mode, reason };
}

/** What to tell the operator when agents run without isolation, else null. */
export function isolationWarning(): string | null {
  const status = isolationStatus();
  if (status.active) return null;
  return status.mode === "required"
    ? `Agents can't start: isolation is required but not available here, because ${status.reason}.`
    : `Agents run without isolation and can reach this app's files, because ${status.reason}.`;
}

export interface SandboxOptions {
  /** Extra folders the command may write to. */
  writable?: string[];
  /** Leave database ports open (an MCP server the operator configured may need one). */
  openNetwork?: boolean;
}

function onPath(command: string, env: Env, cwd: string): boolean {
  const isFile = (file: string) => {
    try { fs.accessSync(/*turbopackIgnore: true*/ file, fs.constants.X_OK); return true; } catch { return false; }
  };
  if (command.includes("/")) return isFile(path.resolve(/*turbopackIgnore: true*/ cwd, command));
  return (env.PATH ?? "/usr/bin:/bin").split(":").some((dir) => dir && isFile(path.join(dir, command)));
}

/** The command line that runs `command` under the limits, for spawn() and execFile(). */
export function sandboxCommand(command: string, args: readonly string[], opts: SandboxOptions & { env?: Env; cwd?: string } = {}): [string, string[]] {
  const status = isolationStatus();
  const env = opts.env ?? process.env;
  if (!status.active) {
    if (status.mode !== "required") return [command, [...args]];
    return ["/bin/sh", ["-c", 'echo "$1" >&2; exit 126', "sh", isolationWarning() ?? ""]];
  }
  // Started directly, so a missing program is still reported as ENOENT.
  if (!onPath(command, env, opts.cwd ?? process.cwd())) return [command, [...args]];
  const { python, script } = findLauncher().launcher!;
  return [python, ["-I", script, JSON.stringify(policyFor(env, opts)), command, ...args]];
}

function spawnWith(sandbox: SandboxOptions, command: string, args: readonly string[] = [], options: SpawnOptions = {}) {
  const cwd = options.cwd ? String(options.cwd) : undefined;
  const [file, argv] = sandboxCommand(command, args, { ...sandbox, env: options.env, cwd });
  return spawn(file, argv, options);
}

/** `spawn()`, under the limits. Same pid, streams, signals and exit code. */
export const spawnAgent = ((command: string, args?: readonly string[], options?: SpawnOptions) => spawnWith({}, command, args, options)) as unknown as typeof spawn;

/** `spawnAgent()` for an operator-configured MCP server: database ports stay open. */
export const spawnMcpServer = ((command: string, args?: readonly string[], options?: SpawnOptions) => spawnWith({ openNetwork: true }, command, args, options)) as unknown as typeof spawn;

/** `spawnAgent()` for installers, which write to the tools folder. */
export const spawnInstaller = ((command: string, args?: readonly string[], options?: SpawnOptions) => spawnWith({ writable: [getToolsDir()] }, command, args, options)) as unknown as typeof spawn;

/** simple-git's `binary`: git runs a repo's hooks and whatever its config names. */
export function sandboxedGitBinary(): string | undefined {
  return isolationStatus().active ? findLauncher().launcher!.git : undefined;
}

/** What scripts/agent-git.sh reads. */
export function sandboxedGitEnv(): Record<string, string> {
  const status = isolationStatus();
  if (!status.active) return {};
  return { CTM_GIT_SANDBOX: JSON.stringify(policyFor({}, { scopesFromArgs: true })), CTM_SANDBOX_PYTHON: findLauncher().launcher!.python };
}

/** Why an agent's file tool may not use this path, else null. Holds without Landlock too. */
export function agentFileProblem(target: string, cwd: string, write: boolean): string | null {
  if (isolationMode() === "off") return null;
  const policy = policyFor({}, {});
  const real = { ...policy, protect: policy.protect.map(realPath), rw: policy.rw.map(realPath), ro: policy.ro.map(realPath), scopes: policy.scopes.map(realPath) };
  return fileAccessProblem(realPath(target), realPath(cwd), write, real);
}
