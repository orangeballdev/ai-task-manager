import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "child_process";
import fs from "fs";
import { describeKilledProcesses, killProcessTree, parseProcStat, readProcessTable, selectProcessTree, type ProcEntry } from "../process-tree";

/** Alive and not a zombie (a killed process lingers as one until its parent reaps it). */
function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return process.platform !== "linux";
  }
}

const p = (pid: number, ppid: number, pgid: number, command = `cmd${pid}`): ProcEntry => ({ pid, ppid, pgid, command });

describe("parseProcStat", () => {
  it("reads pid, name, ppid and pgid, even when the name has spaces and parentheses", () => {
    assert.deepEqual(parseProcStat("1234 (bash) S 1000 1234 1234 0 -1"), { pid: 1234, comm: "bash", ppid: 1000, pgid: 1234 });
    assert.deepEqual(parseProcStat("77 (Web Content (x)) R 5 70 70 0"), { pid: 77, comm: "Web Content (x)", ppid: 5, pgid: 70 });
    assert.equal(parseProcStat("garbage"), null);
  });
});

describe("selectProcessTree", () => {
  // worker 100 (group 100) → claude 200 (same group) → bash 300 (own group 300) → chromium 400 (group 300)
  //                                                   → mcp 210 (group 100)
  // chromium renderer 500 was re-parented to init (ppid 1) but is still in group 300.
  // 900 is unrelated.
  const table = [
    p(1, 0, 1), p(100, 1, 100), p(200, 100, 100), p(210, 200, 100), p(300, 200, 300), p(400, 300, 300), p(500, 1, 300), p(900, 1, 900),
  ];

  it("collects descendants, their own process groups and re-parented group members", () => {
    const sel = selectProcessTree(table, 200, { includeRoot: true, protectedPids: [100], protectedPgids: [100] });
    assert.deepEqual(sel.processes.map((x) => x.pid).sort((a, b) => a - b), [200, 210, 300, 400, 500]);
    assert.deepEqual(sel.pgids, [300], "the worker's own group is never signalled as a whole");
  });

  it("can leave the root alone (kill only what it started)", () => {
    const sel = selectProcessTree(table, 200, { includeRoot: false, protectedPids: [100], protectedPgids: [100] });
    assert.ok(!sel.processes.some((x) => x.pid === 200));
    assert.ok(sel.processes.some((x) => x.pid === 500));
  });

  it("never selects init, the caller or unrelated processes, and survives a cycle", () => {
    const sel = selectProcessTree([...table, p(600, 601, 600), p(601, 600, 600)], 600, { includeRoot: true, protectedPids: [100] });
    assert.deepEqual(sel.processes.map((x) => x.pid).sort(), [600, 601]);
    const none = selectProcessTree(table, 12345, { includeRoot: true });
    assert.deepEqual(none, { processes: [], pgids: [] });
  });

  it("describes what was killed, truncated", () => {
    const text = describeKilledProcesses([p(1, 0, 0, "a"), p(2, 0, 0, "b"), p(3, 0, 0, "c")], 2);
    assert.equal(text, "1 a; 2 b and 1 more");
  });
});

describe("killProcessTree (real processes)", { skip: process.platform === "win32" }, () => {
  it("kills grandchildren, not just the top pid", async () => {
    // sh → sh → sleep: the grandchild is what used to be orphaned.
    const child = spawn("sh", ["-c", "sh -c 'sleep 60' & sleep 60"], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 300));
    const table = readProcessTable();
    const ownGroup = table.find((x) => x.pid === process.pid)?.pgid;
    const before = selectProcessTree(table, child.pid!, { includeRoot: true, protectedPids: [process.pid], protectedPgids: ownGroup ? [ownGroup] : [] });
    assert.ok(!before.processes.some((x) => x.pid === process.pid || x.pid === process.ppid), "never the test runner itself");
    assert.ok(before.processes.length >= 3, `expected the whole tree, got ${before.processes.map((x) => x.command).join(", ")}`);

    const killed = killProcessTree(child.pid, { includeRoot: true, graceMs: 200 });
    assert.ok(killed.length >= 3);
    await new Promise((r) => setTimeout(r, 600));
    for (const proc of before.processes) {
      assert.ok(!isRunning(proc.pid), `process ${proc.pid} (${proc.command}) survived`);
    }
  });
});
