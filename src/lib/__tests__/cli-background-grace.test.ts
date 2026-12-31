/**
 * End-to-end: CliProvider against a fake `claude` binary (first on PATH) that behaves like the
 * real CLI did in task cmxtpefn9000201mvo8hqc9cm — it starts a background shell whose child
 * never exits, ends its turn with the completion marker, and then refuses to exit while that
 * background shell is alive. The run must not hang: after the grace period the leftover process
 * tree is killed and the run finishes on the agent's result. Cancelling must kill the whole tree
 * (grandchildren included) too.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { CliProvider } from "../providers/cli";

const FAKE_CLAUDE = `#!/usr/bin/env node
const { spawn } = require("child_process");
const fs = require("fs");
const mode = process.env.FAKE_CLAUDE_MODE;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
// sh → sh → sleep, like a wrapper script around a headless browser.
const bg = spawn("sh", ["-c", "sh -c 'sleep 300' & sleep 300"], { stdio: "ignore" });
let bgAlive = true;
bg.on("exit", () => { bgAlive = false; });
fs.writeFileSync(process.env.FAKE_CLAUDE_PIDS, JSON.stringify({ cli: process.pid, bg: bg.pid }));
let stdinClosed = false;
const maybeExit = () => { if (stdinClosed && !bgAlive) process.exit(0); };
bg.on("exit", maybeExit);
process.stdin.on("data", () => {});
process.stdin.on("end", () => { stdinClosed = true; maybeExit(); });
out({ type: "system", subtype: "init", session_id: "11111111-1111-4111-8111-111111111111" });
out({ type: "system", subtype: "task_started", task_id: "bg1", task_type: "local_bash", description: "chromium --print-to-pdf" });
if (mode === "end-turn") {
  setTimeout(() => {
    out({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Guide written to output/guide.html.\\n---TASK_COMPLETE---" }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "Guide written.\\n---TASK_COMPLETE---" });
  }, 100);
}
// mode "busy": keep the turn going forever (until cancelled).
setInterval(() => {}, 1000);
`;

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return process.platform !== "linux";
  }
}

/** Every pid under `root` (inclusive), from /proc. */
function treeOf(root: number): number[] {
  if (process.platform !== "linux") return [root];
  const kids = new Map<number, number[]>();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      kids.set(ppid, [...(kids.get(ppid) ?? []), Number(name)]);
    } catch { /* gone */ }
  }
  const out: number[] = [];
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift()!;
    out.push(pid);
    queue.push(...(kids.get(pid) ?? []));
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("CliProvider background work", { skip: process.platform === "win32" }, () => {
  let dir: string;
  let savedPath: string | undefined;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-"));
    fs.writeFileSync(path.join(dir, "claude"), FAKE_CLAUDE, { mode: 0o755 });
    savedPath = process.env.PATH;
    process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
    process.env.AI_TASK_MANAGER_AGENT_ENV = "FAKE_CLAUDE_*";
    process.env.FAKE_CLAUDE_PIDS = path.join(dir, "pids.json");
  });

  after(() => {
    process.env.PATH = savedPath;
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_PIDS;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("stops waiting after the grace period, kills the leftover tree and finishes on the agent's result", async () => {
    process.env.FAKE_CLAUDE_MODE = "end-turn";
    const provider = new CliProvider(60_000);
    provider.backgroundGraceMs = 1500;
    const logs: string[] = [];
    let bgTree: number[] = [];
    const startedAt = Date.now();
    const run = provider.execute("task-grace", { system: "s", user: "u" }, (chunk) => { logs.push(chunk); }, undefined, dir);
    // Snapshot the background tree while it's alive.
    await sleep(800);
    const pids = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_PIDS!, "utf8")) as { cli: number; bg: number };
    bgTree = treeOf(pids.bg);
    assert.ok(bgTree.length >= 3, "the fake background job has grandchildren");

    const result = await run;
    const elapsed = Date.now() - startedAt;
    assert.equal(result.success, true, result.error);
    assert.ok(elapsed < 20_000, `finished in ${elapsed}ms rather than hanging`);
    assert.ok(logs.some((l) => /Keeping the session open until it finishes \(at most 2 seconds\)/.test(l)), logs.join("\n"));
    assert.ok(logs.some((l) => /Stopping the leftover background processes/.test(l)), logs.join("\n"));
    assert.ok(logs.some((l) => /^Killed \d+ leftover background process/.test(l)), logs.join("\n"));
    await sleep(300);
    for (const pid of bgTree) assert.ok(!isRunning(pid), `background process ${pid} survived`);
  });

  it("cancelling kills the CLI's whole process tree, grandchildren included", async () => {
    process.env.FAKE_CLAUDE_MODE = "busy";
    const provider = new CliProvider(60_000);
    let cancelled = false;
    const run = provider.execute("task-cancel", { system: "s", user: "u" }, () => {}, undefined, dir, async () => cancelled);
    await sleep(800);
    const pids = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_PIDS!, "utf8")) as { cli: number; bg: number };
    const tree = treeOf(pids.cli);
    assert.ok(tree.length >= 4, "cli → sh → sh → sleep");
    cancelled = true;
    const result = await run;
    assert.equal(result.success, false);
    assert.equal(result.error, "Task killed");
    await sleep(500);
    for (const pid of tree) assert.ok(!isRunning(pid), `process ${pid} survived the cancel`);
  });
});
