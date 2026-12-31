/**
 * Git env stripping and its operator opt-out (AI_TASK_MANAGER_KEEP_GIT_ENV).
 *
 * Default: every guarded git key inherited from the host (GIT_*, SSH_ASKPASS,
 * editor/pager keys) is removed before git runs. With the variable set, the keys
 * are kept and simple-git is told to let them through.
 *
 *   npx tsx --test src/lib/__tests__/git-env.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { simpleGit } from "simple-git";
import { KEEP_GIT_ENV_VAR, keepHostGitEnv, buildGitEnv, hostGitEnvAllowance, isStrippedGitEnvKey, gitOptions } from "../git-env";

const HOST = {
  PATH: process.env.PATH,
  HOME: "/home/x",
  GIT_AUTHOR_NAME: "Host Author",
  GIT_DIR: "/somewhere/.git",
  SSH_ASKPASS: "/usr/bin/askpass",
  GIT_PAGER: "less",
};

describe("keepHostGitEnv", () => {
  it("is off when the variable is unset, empty or falsy", () => {
    assert.equal(keepHostGitEnv({}), false);
    for (const v of ["", " ", "0", "false", "no", "off", "maybe"]) {
      assert.equal(keepHostGitEnv({ [KEEP_GIT_ENV_VAR]: v }), false, `"${v}"`);
    }
  });

  it("is on for truthy values, case-insensitively", () => {
    for (const v of ["1", "true", "TRUE", "yes", "on", " On "]) {
      assert.equal(keepHostGitEnv({ [KEEP_GIT_ENV_VAR]: v }), true, `"${v}"`);
    }
  });

  it("uses the app-level naming convention", () => {
    assert.equal(KEEP_GIT_ENV_VAR, "AI_TASK_MANAGER_KEEP_GIT_ENV");
  });
});

describe("buildGitEnv — stripped (default)", () => {
  it("drops every guarded git key and SSH_ASKPASS, keeps the rest", () => {
    const env = buildGitEnv(HOST);
    assert.equal(env.HOME, "/home/x");
    assert.equal(env.PATH, process.env.PATH);
    for (const k of ["GIT_AUTHOR_NAME", "GIT_DIR", "SSH_ASKPASS", "GIT_PAGER"]) {
      assert.equal(k in env, false, `${k} should be stripped`);
    }
  });

  it("still layers our own extra keys on top", () => {
    const env = buildGitEnv(HOST, { GIT_SSH_COMMAND: "ssh -i k" });
    assert.equal(env.GIT_SSH_COMMAND, "ssh -i k");
    assert.equal("GIT_DIR" in env, false);
  });

  it("strips when the opt-out is set to a falsy value", () => {
    const env = buildGitEnv({ ...HOST, [KEEP_GIT_ENV_VAR]: "false" });
    assert.equal("GIT_AUTHOR_NAME" in env, false);
  });

  it("classifies keys", () => {
    assert.equal(isStrippedGitEnvKey("GIT_DIR"), true);
    assert.equal(isStrippedGitEnvKey("SSH_ASKPASS"), true);
    assert.equal(isStrippedGitEnvKey("HOME"), false);
  });
});

describe("buildGitEnv — kept (opt-out set)", () => {
  it("keeps the host's git keys and still applies extra on top", () => {
    const env = buildGitEnv({ ...HOST, [KEEP_GIT_ENV_VAR]: "1" }, { GIT_SSH_COMMAND: "ssh -i k" });
    assert.equal(env.GIT_AUTHOR_NAME, "Host Author");
    assert.equal(env.GIT_DIR, "/somewhere/.git");
    assert.equal(env.SSH_ASKPASS, "/usr/bin/askpass");
    assert.equal(env.GIT_PAGER, "less");
    assert.equal(env.GIT_SSH_COMMAND, "ssh -i k");
  });
});

describe("hostGitEnvAllowance / gitOptions", () => {
  it("allows nothing extra by default and leaves options untouched", () => {
    assert.deepEqual(hostGitEnvAllowance(HOST), { allowEnvironment: [], allowConfig: [], unsafe: {} });
    const opts = { allowConfig: ["remote.origin.fetch"] };
    const { binary, ...rest } = gitOptions(opts, HOST);
    assert.deepEqual(rest, opts);
    // The wrapper that puts a repo's hooks under the agent limits, where the machine supports it.
    assert.ok(binary === undefined || String(binary).endsWith("agent-git.sh"));
  });

  it("allows the host's guarded keys when the opt-out is set", () => {
    const env = { ...HOST, [KEEP_GIT_ENV_VAR]: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.proxy", GIT_CONFIG_VALUE_0: "x", GIT_CONFIG_PARAMETERS: "'a.b'='c'" };
    const a = hostGitEnvAllowance(env);
    for (const k of ["GIT_AUTHOR_NAME", "GIT_DIR", "GIT_PAGER", "GIT_CONFIG_KEY_0", "GIT_CONFIG_PARAMETERS"]) {
      assert.ok(a.allowEnvironment.includes(k), k);
    }
    assert.ok(!a.allowEnvironment.includes("HOME"));
    assert.deepEqual(a.allowConfig, ["http.proxy"]);
    assert.equal(a.unsafe.allowUnsafeConfigEnvCount, true);
  });

  it("merges the allowance with the caller's own options", () => {
    const merged = gitOptions(
      { allowEnvironment: ["GIT_SSH_COMMAND"], allowConfig: ["remote.origin.fetch"], unsafe: { allowUnsafeSshCommand: true } },
      { ...HOST, [KEEP_GIT_ENV_VAR]: "true" },
    );
    assert.ok(merged.allowEnvironment?.includes("GIT_SSH_COMMAND"));
    assert.ok(merged.allowEnvironment?.includes("GIT_AUTHOR_NAME"));
    assert.deepEqual(merged.allowConfig, ["remote.origin.fetch"]);
    assert.equal(merged.unsafe?.allowUnsafeSshCommand, true);
  });
});

describe("real git run", () => {
  function repo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-gitenv-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Config Author"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "c@c"], { cwd: dir });
    return dir;
  }
  const hostEnv = (keep: boolean) => {
    const env: Record<string, string | undefined> = { ...process.env, GIT_AUTHOR_NAME: "Host Author", GIT_AUTHOR_EMAIL: "h@h" };
    delete env[KEEP_GIT_ENV_VAR];
    if (keep) env[KEEP_GIT_ENV_VAR] = "1";
    return env;
  };

  it("strips the host's GIT_AUTHOR_NAME by default", async () => {
    const dir = repo();
    try {
      const env = hostEnv(false);
      const git = simpleGit(dir, gitOptions({}, env)).env(buildGitEnv(env));
      assert.match(await git.raw(["var", "GIT_AUTHOR_IDENT"]), /^Config Author <c@c>/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes the host's GIT_AUTHOR_NAME through when the opt-out is set", async () => {
    const dir = repo();
    try {
      const env = hostEnv(true);
      const git = simpleGit(dir, gitOptions({}, env)).env(buildGitEnv(env));
      assert.match(await git.raw(["var", "GIT_AUTHOR_IDENT"]), /^Host Author <h@h>/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
