import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { agentBaseEnv } from "../agent-env";

test("only known variables are passed on, whatever the others are called", () => {
  const kept = { PATH: "/bin", HOME: "/home/a", HTTPS_PROXY: "http://p", https_proxy: "http://p", CTM_LIBRARY_DIR: "/lib", ANTHROPIC_BASE_URL: "http://b", npm_config_registry: "http://r" };
  const source = {
    ...kept, DATABASE_URL: "file:/data/dev.db", MY_DB: "postgres://db", PGHOST: "db", REDIS_URL: "redis://r", WORKSPACES_PATH: "/w",
    SECRETS_MASTER_KEY: "k", CONNECTORS_ENCRYPTION_KEY: "k", SLACK_BOT_TOKEN: "x", AWS_ACCESS_KEY_ID: "id", SOMETHING_NEW: "1", GIT_DIR: "/x",
  };
  assert.deepEqual(agentBaseEnv(source), kept);
  assert.equal(source.DATABASE_URL, "file:/data/dev.db", "the source is not changed");
});

test("cloud credentials stay only when Claude signs in with them", () => {
  assert.equal(agentBaseEnv({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "p" }).AWS_PROFILE, "p");
  assert.equal(agentBaseEnv({ CLAUDE_CODE_USE_VERTEX: "1", CLOUD_ML_REGION: "r" }).CLOUD_ML_REGION, "r");
  assert.equal(agentBaseEnv({ CLOUD_ML_REGION: "r" }).CLOUD_ML_REGION, undefined);
});

test("an operator can add names and prefixes, but not everything", () => {
  const env = agentBaseEnv({ AI_TASK_MANAGER_AGENT_ENV: "FOO, BAR_*, *", FOO: "1", BAR_X: "1", FOO_2: "1", DATABASE_URL: "x" });
  assert.deepEqual(Object.keys(env).sort(), ["BAR_X", "FOO"]);
});

const SRC = path.join(__dirname, "..", "..");
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return name === "__tests__" || name === "generated" ? [] : sourceFiles(file);
    return /\.tsx?$/.test(name) ? [file] : [];
  });
}

// These run one fixed git or gh command that executes nothing from a repository.
const MAY_PASS_OWN_ENV = ["lib/review-pr-state.ts", "app/api/git/branches/route.ts", "app/api/git/test/route.ts", "app/api/git/tree/route.ts"];

test("nothing else hands this process's whole environment to a child", () => {
  const found = sourceFiles(SRC).filter((file) => /\.\.\.process\.env\b|\benv:[^\n]*\bprocess\.env\b(?!\.)|buildGitEnv\(process\.env/.test(
    readFileSync(file, "utf8").replace(/^\s*(\*|\/\/).*$/gm, ""),
  )).map((file) => path.relative(SRC, file)).filter((file) => !MAY_PASS_OWN_ENV.includes(file));
  // Typed parameters such as `env: Env = process.env` read it, they don't pass it on.
  assert.deepEqual(found.filter((f) => !["lib/http-proxy.ts", "lib/git-env.ts", "lib/test-db-guard.ts", "lib/agent-sandbox.ts"].includes(f)), [], "use agentBaseEnv()");
});

// Fixed programs of the app's own; nothing from a repository or an agent runs through these.
const MAY_START_DIRECTLY = [
  "lib/agent-sandbox-runtime.ts", "worker/capabilities.ts", "lib/process-tree.ts", "lib/agent-tools-runtime.ts", "lib/knowledge.ts",
  "lib/review-pr-state.ts", "app/api/setup/verify/route.ts", "app/api/git/branches/route.ts", "app/api/git/test/route.ts", "app/api/git/tree/route.ts",
];

test("everything else is started under the agent limits", () => {
  const found: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(SRC, file);
    if (MAY_START_DIRECTLY.includes(rel)) continue;
    const src = readFileSync(file, "utf8").replace(/^\s*(\*|\/\/).*$/gm, "");
    // sandboxCommand() builds the command line for the execFile family.
    for (const m of src.matchAll(/(?<![\w.])(spawn|spawnSync|exec|execSync|execAsync|execFile|execFileSync|execFileAsync|fork)\((?!\.\.\.(sandboxCommand|command)\b)/g)) found.push(`${rel}: ${m[0]}`);
  }
  assert.deepEqual(found, [], "use spawnAgent() or sandboxCommand() from agent-sandbox-runtime.ts");
});

test("a CLI or shell is started with an env option", () => {
  const missing: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/spawnAgent\(\s*("claude"|"bash"|codexCommand\(\))/g)) {
      if (!/\benv\b/.test(src.slice(m.index, m.index + 1200))) missing.push(`${path.relative(SRC, file)}:${src.slice(0, m.index).split("\n").length}`);
    }
  }
  assert.deepEqual(missing, []);
});
