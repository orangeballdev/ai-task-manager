/**
 * File-system half of resuming an agent's Claude CLI session (pure half: cli-session.ts).
 *
 * The CLI writes each session to `<config dir>/projects/<sanitised cwd>/<session id>.jsonl`.
 * A task can resume on a different connection (rate-limit auto-switch, login hand-off), whose
 * config dir is different, so the transcript is copied across — into the same project folder
 * name, since the workspace (the cwd) is the same.
 */
import fs from "fs";
import os from "os";
import path from "path";
import type { StoredAgentSession } from "./cli-session";

/** The config dir the Claude CLI uses when a connection leaves it blank. */
export function effectiveClaudeConfigDir(configDir?: string | null): string {
  return configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

/** `<config dir>/projects/<project>/<id>.jsonl`, or null when no project folder has it. */
export function findSessionFile(configDir: string, sessionId: string): string | null {
  const projects = path.join(configDir, "projects");
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const file = path.join(projects, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/**
 * Makes the stored session available to a CLI running with `targetConfigDir`. Returns false when
 * the transcript can't be found (deleted, another host), in which case the run starts fresh.
 */
export function prepareSessionForResume(stored: StoredAgentSession, targetConfigDir: string): boolean {
  try {
    const source = findSessionFile(stored.configDir, stored.sessionId);
    if (!source) return false;
    if (path.resolve(stored.configDir) === path.resolve(targetConfigDir)) return true;
    const project = path.basename(path.dirname(source));
    const destDir = path.join(targetConfigDir, "projects", project);
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(source, path.join(destDir, `${stored.sessionId}.jsonl`));
    return true;
  } catch {
    return false;
  }
}
