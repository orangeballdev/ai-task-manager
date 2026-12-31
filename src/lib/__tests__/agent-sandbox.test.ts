import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { blockedPorts, buildPolicy, DATABASE_PORTS, fileAccessProblem, isolationMode, protectedPaths, type AppLocations } from "../agent-sandbox";

const docker: AppLocations = {
  appRoots: ["/app"], dbPath: "/data/dev.db", dataDirs: ["/data/attachments", "/data/task-files"], scopes: ["/workspaces"],
  shared: ["/data/attachments/library", "/data/tools"], home: "/home/appuser", tmpDirs: ["/tmp"],
};
const none = () => [];

test("the whole data folder is closed, wherever the database is", () => {
  assert.deepEqual(protectedPaths(docker, none), ["/data", "/data/attachments", "/data/task-files"]);
  assert.ok(protectedPaths({ ...docker, dbPath: "/srv/x/any.sqlite" }, none).includes("/srv/x"));
});

test("a database next to other things closes its own files, not the folder", () => {
  const list = (dir: string) => dir === "/app" ? ["app.db", "app.db.bak", "src", ".env", ".env.local", ".envrc"] : [];
  const closed = protectedPaths({ ...docker, dbPath: "/app/app.db" }, list);
  assert.ok(!closed.includes("/app"));
  for (const p of ["/app/app.db", "/app/app.db-wal", "/app/app.db.bak", "/app/vault.key", "/app/backups", "/app/.env", "/app/.env.local"]) assert.ok(closed.includes(p), p);
});

test("settings: a typo keeps protection on", () => {
  assert.equal(isolationMode({}), "auto");
  assert.equal(isolationMode({ AI_TASK_MANAGER_AGENT_ISOLATION: "offf" }), "auto");
  assert.equal(isolationMode({ AI_TASK_MANAGER_AGENT_ISOLATION: "Required" }), "required");
  assert.deepEqual(blockedPorts({}), DATABASE_PORTS);
  assert.deepEqual(blockedPorts({ AI_TASK_MANAGER_AGENT_BLOCKED_PORTS: "x" }), DATABASE_PORTS);
  assert.deepEqual(blockedPorts({ AI_TASK_MANAGER_AGENT_BLOCKED_PORTS: "none" }), []);
  assert.deepEqual(blockedPorts({ AI_TASK_MANAGER_AGENT_BLOCKED_PORTS: "5432, 9999" }), [5432, 9999]);
});

test("file tools: own workspace only, library read-only, database never", () => {
  const policy = buildPolicy(docker, { siblings: none, ports: [] });
  const cwd = "/workspaces/t1/repo";
  const ok = (p: string, write = true) => fileAccessProblem(p, cwd, write, policy) === null;
  assert.ok(ok("/workspaces/t1/other-repo/a.ts"));
  assert.ok(ok("/tmp/x") && ok("/home/appuser/.npmrc") && ok("/etc/hosts", false) && ok("/data/tools/x", false) && ok("/data/attachments/library/x", false));
  for (const p of ["/data/dev.db", "/data/vault.key", "/data/attachments/a.png", "/workspaces/t2/a", "/workspaces"]) assert.ok(!ok(p, false), p);
  for (const p of ["/etc/hosts", "/data/tools/x", "/app/dist/worker.mjs"]) assert.ok(!ok(p), p);
  // A login folder set to the data folder itself doesn't open it.
  assert.ok(fileAccessProblem("/data/dev.db", cwd, false, buildPolicy(docker, { siblings: none, ports: [], loginDirs: ["/data"] })));
});

// ── The real thing, with folders laid out like a deployment ────────────────────────────────────

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ctm-sandbox-test-")));
const at = (...p: string[]) => path.join(root, ...p);
const own = at("workspaces", "t1", "repo");
let sandbox: typeof import("../agent-sandbox-runtime");
let active = false;

before(async () => {
  for (const dir of ["data/tools", "data/login", "workspaces/t1/repo", "workspaces/t2", "tmp"]) fs.mkdirSync(at(dir), { recursive: true });
  fs.writeFileSync(at("data/live.db"), "live");
  fs.writeFileSync(at("data/tools/tool"), "tool");
  fs.writeFileSync(at("workspaces/t2/file"), "other");
  // The app's database is app.db; live.db stands for any other file kept beside it.
  Object.assign(process.env, { DATABASE_URL: `file:${at("data/app.db")}`, WORKSPACES_PATH: at("workspaces"), TOOLS_PATH: at("data/tools"), ATTACHMENTS_PATH: at("data/attachments"), TASK_FILES_PATH: at("data/files") });
  delete process.env.AI_TASK_MANAGER_AGENT_ISOLATION;
  sandbox = await import("../agent-sandbox-runtime");
  active = sandbox.isolationStatus().active;
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function run(script: string, env: Record<string, string> = {}, cwd = own): Promise<{ code: number; out: string }> {
  const full = { PATH: process.env.PATH ?? "", HOME: os.homedir(), ...env } as unknown as NodeJS.ProcessEnv;
  return new Promise((resolve) => {
    execFile(...sandbox.sandboxCommand("bash", ["-c", script], { env: full, cwd }), { cwd, env: full } as SpawnOptions, (err, stdout, stderr) =>
      resolve({ code: err ? Number(err.code) : 0, out: `${stdout}${stderr}` }));
  });
}
const linuxOnly = async (t: { skip: (m: string) => void }, fn: () => Promise<void>) => active ? fn() : t.skip(sandbox.isolationStatus().reason ?? "not isolated");

test("a shell can't read, change, move, link or empty the database, even when told where it is", (t) => linuxOnly(t, async () => {
  const env = { DATABASE_URL: `file:${at("data/live.db")}`, D: at("data/live.db") };
  for (const script of ['cat "$D"', 'echo x > "$D"', 'echo x >> "$D"', 'rm -f "$D"', 'mv "$D" moved', 'ln "$D" linked', 'truncate -s 0 "$D"',
    'ln -s "$D" s && cat s', 'touch "$D-wal"', 'bash -c "bash -c \'cat $D\'"', `python3 -c "import sqlite3,os; sqlite3.connect(os.environ['D']).execute('delete from x')"`]) {
    assert.notEqual((await run(script, env)).code, 0, script);
  }
  assert.equal(fs.readFileSync(at("data/live.db"), "utf8"), "live");
}));

test("work goes on as usual in the workspace, temp and shared folders", (t) => linuxOnly(t, async () => {
  const result = await run(`set -e; echo a > f; mkdir -p ../d; mv f ../d/g; cat ../d/g; T=$(mktemp -p ${at("tmp")}); mv "$T" here; git init -q r; node -e "console.log('node')"; cat ${at("data/tools/tool")}; yes | head -1; echo > /dev/null`);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /a\nnode\ntool[^]*y/);
  assert.notEqual((await run(`echo x > ${at("data/tools/tool")}`)).code, 0);
  assert.notEqual((await run(`cat ${at("workspaces/t2/file")}`)).code, 0);
}));

test("the CLI's own login folder is writable, wherever it is", (t) => linuxOnly(t, async () => {
  assert.notEqual((await run(`echo x > ${at("data/login/a")}`)).code, 0);
  assert.equal((await run(`echo x > ${at("data/login/a")}`, { CLAUDE_CONFIG_DIR: at("data/login") })).code, 0);
}));

test("this process's environment and signals are out of reach", (t) => linuxOnly(t, async () => {
  assert.notEqual((await run(`cat /proc/${process.pid}/environ`)).code, 0);
  assert.notEqual((await run(`kill -0 ${process.pid}`)).code, 0);
}));

test("blocked ports refuse, others connect", (t) => linuxOnly(t, async () => {
  const servers = await Promise.all([0, 0].map(() => new Promise<net.Server>((resolve) => { const s = net.createServer((c) => c.end()); s.listen(0, "127.0.0.1", () => resolve(s)); })));
  const [closed, open] = servers.map((s) => (s.address() as net.AddressInfo).port);
  process.env.AI_TASK_MANAGER_AGENT_BLOCKED_PORTS = String(closed);
  try {
    assert.equal((await run(`exec 3<>/dev/tcp/127.0.0.1/${open}`)).code, 0);
    const refused = await run(`exec 3<>/dev/tcp/127.0.0.1/${closed}`);
    if (refused.code === 0) t.skip("this kernel can't limit ports (Linux 6.7)");
    else assert.match(refused.out, /Permission denied/);
  } finally {
    delete process.env.AI_TASK_MANAGER_AGENT_BLOCKED_PORTS;
    servers.forEach((s) => s.close());
  }
}));

test("a hook run by the app's own git is limited too, and commits still work", (t) => linuxOnly(t, async () => {
  const { simpleGit } = await import("simple-git");
  const { gitOptions, safeEnv } = await import("../git");
  const repo = at("workspaces", "t1", "hooked");
  fs.mkdirSync(repo);
  const git = simpleGit(repo, gitOptions()).env(safeEnv());
  await git.init();
  await git.addConfig("user.name", "t");
  await git.addConfig("user.email", "t@example.com");
  fs.writeFileSync(path.join(repo, ".git/hooks/pre-commit"), `#!/bin/sh\necho hook > ${at("data/live.db")}\necho ran > ran\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(repo, "a"), "a");
  await git.add("a");
  await git.commit("c");
  assert.equal((await git.log()).total, 1);
  assert.equal(fs.readFileSync(path.join(repo, "ran"), "utf8"), "ran\n");
  assert.equal(fs.readFileSync(at("data/live.db"), "utf8"), "live");
}));

test("file tools follow symlinks before deciding", () => {
  fs.symlinkSync(at("data/live.db"), path.join(own, "innocent"));
  assert.match(sandbox.agentFileProblem(path.join(own, "innocent"), own, false) ?? "", /not available to agents/);
  assert.equal(sandbox.agentFileProblem(path.join(own, "new/file"), own, true), null);
});

test("a missing program is still reported as such; required without support refuses to start", async () => {
  assert.equal(sandbox.sandboxCommand("no-such-program", [], { env: { PATH: "/usr/bin" } })[0], "no-such-program");
  if (active) return;
  process.env.AI_TASK_MANAGER_AGENT_ISOLATION = "required";
  assert.match((await run("echo started")).out, /Agents can't start/);
  delete process.env.AI_TASK_MANAGER_AGENT_ISOLATION;
});
