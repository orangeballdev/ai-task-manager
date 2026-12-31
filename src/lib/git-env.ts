import type { SimpleGitOptions } from "simple-git";
import { sandboxedGitBinary } from "./agent-sandbox-runtime";
import { isGuardedEnvKey } from "@simple-git/argv-parser";

/**
 * Operator opt-out (deployment config only, no UI): when set to a truthy value
 * (`1`, `true`, `yes`, `on`), git commands run by the app and worker keep the
 * host's git-related environment variables (`GIT_*`, `SSH_ASKPASS`, editor/pager
 * keys, …) instead of having them stripped. Unset, empty or anything else keeps
 * the default: strip them.
 */
export const KEEP_GIT_ENV_VAR = "AI_TASK_MANAGER_KEEP_GIT_ENV";

type Env = Record<string, string | undefined>;

/** True only when the operator explicitly set {@link KEEP_GIT_ENV_VAR} to a truthy value. */
export function keepHostGitEnv(env: Env = process.env): boolean {
  const v = env[KEEP_GIT_ENV_VAR]?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Keys stripped from the environment handed to git by default. */
export function isStrippedGitEnvKey(key: string): boolean {
  return key === "SSH_ASKPASS" || isGuardedEnvKey(key.toLowerCase());
}

/**
 * The environment to pass to simple-git's `.env()`: a copy of `source` with every
 * guarded git key removed (unless `keep`), then `extra` (keys we set on purpose,
 * e.g. GIT_SSH_COMMAND, which the caller must allow) layered on top.
 */
export function buildGitEnv(source: Env, extra?: Record<string, string>, keep = keepHostGitEnv(source)): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (!keep && isStrippedGitEnvKey(key)) continue;
    env[key] = value;
  }
  return extra ? { ...env, ...extra } : env;
}

export interface GitEnvAllowance {
  allowEnvironment: string[];
  allowConfig: string[];
  unsafe: { allowUnsafeConfigEnvCount?: true };
}

/**
 * What simple-git must be told so the host's guarded keys in `env` survive: it
 * drops (or rejects) any guarded key not named in `allowEnvironment`, checks
 * `GIT_CONFIG_KEY_<n>` entries against `allowConfig`, and only accepts
 * `GIT_CONFIG_PARAMETERS` with `unsafe.allowUnsafeConfigEnvCount`.
 * Empty when stripping is on (the default), so nothing extra is allowed.
 */
export function hostGitEnvAllowance(env: Env, keep = keepHostGitEnv(env)): GitEnvAllowance {
  const out: GitEnvAllowance = { allowEnvironment: [], allowConfig: [], unsafe: {} };
  if (!keep) return out;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !isGuardedEnvKey(key.toLowerCase())) continue;
    out.allowEnvironment.push(key);
    if (/^GIT_CONFIG_KEY_\d+$/i.test(key) && value.trim()) out.allowConfig.push(value.trim());
    if (key.toUpperCase() === "GIT_CONFIG_PARAMETERS") out.unsafe.allowUnsafeConfigEnvCount = true;
  }
  return out;
}

/**
 * simple-git options for every instance: `opts` plus, only when the opt-out is set,
 * the allowances that let the host's git env vars through simple-git's guard.
 * Where agents are isolated, git runs through scripts/agent-git.sh; pass `safeEnv()` with it.
 */
export function gitOptions(opts: Partial<SimpleGitOptions> = {}, env: Env = process.env): Partial<SimpleGitOptions> {
  const binary = sandboxedGitBinary();
  if (binary) opts = { ...opts, binary };
  const host = hostGitEnvAllowance(env);
  if (!host.allowEnvironment.length) return opts;
  return {
    ...opts,
    allowEnvironment: [...(opts.allowEnvironment ?? []), ...host.allowEnvironment],
    allowConfig: [...(opts.allowConfig ?? []), ...host.allowConfig],
    unsafe: { ...opts.unsafe, ...host.unsafe },
  };
}
