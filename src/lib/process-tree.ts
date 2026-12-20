/**
 * Kill a process *and everything it started*, grandchildren included.
 *
 * Why this exists: the agent CLI runs shell commands (and background shells) as its children,
 * and those start their own children — a headless Chromium behind a wrapper script, a dev
 * server, a test runner. Signalling only the top PID left those running: after a cancel or a
 * timeout they kept burning CPU, and a background shell whose grandchildren held its output open
 * never reported completion, so the run waited on it forever (task cmxtpefn9000201mvo8hqc9cm).
 *
 * How: take a snapshot of the process table (`/proc` on Linux, `ps` elsewhere), walk it from the
 * root PID to collect every descendant, and also collect the process groups those descendants
 * lead — a background shell is often its own group, and its children stay in that group even
 * after an intermediate process dies and they are re-parented to init, which a plain parent walk
 * would miss. The worker's own process group is never signalled. Everything is sent SIGTERM, and
 * whatever is still alive after a grace period gets SIGKILL.
 *
 * The snapshot must be taken *before* the root dies — once it exits its children are
 * re-parented and no longer reachable from it — which is why callers use this instead of
 * `child.kill()`.
 *
 * `parseProcStat()` and `selectProcessTree()` are pure and unit-tested; the I/O is below them.
 */
import fs from "fs";
import { execFileSync } from "child_process";

export interface ProcEntry {
  pid: number;
  ppid: number;
  /** Process group id. */
  pgid: number;
  /** Command line (or the short process name when the command line isn't readable). */
  command: string;
}

/**
 * Parses one `/proc/<pid>/stat` line. The process name (field 2) is in parentheses and may itself
 * contain spaces and parentheses, so the fixed fields are read after the *last* ")".
 */
export function parseProcStat(content: string): { pid: number; comm: string; ppid: number; pgid: number } | null {
  const open = content.indexOf("(");
  const close = content.lastIndexOf(")");
  if (open === -1 || close === -1 || close < open) return null;
  const pid = Number(content.slice(0, open).trim());
  const comm = content.slice(open + 1, close);
  // After ")": state ppid pgrp session …
  const rest = content.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(rest[1]);
  const pgid = Number(rest[2]);
  if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) return null;
  return { pid, comm, ppid, pgid };
}

export interface ProcessTreeSelection {
  /** Every process to signal, root first when included, then descendants. */
  processes: ProcEntry[];
  /** Process groups to signal as a whole (never the caller's own, never 0 or 1). */
  pgids: number[];
}

/**
 * The processes (and process groups) that belong to `rootPid`'s tree in `table`.
 *
 * - every descendant of `rootPid` (and `rootPid` itself with `includeRoot`);
 * - the process group of each of those, unless it's in `protectedPgids` (the caller's own group
 *   — a child spawned without `detached` shares it) or a system group (0/1);
 * - any other process in one of those groups (a grandchild re-parented to init when the shell
 *   between it and the root died).
 *
 * `protectedPids` (the caller itself) are never selected.
 */
export function selectProcessTree(
  table: ProcEntry[],
  rootPid: number,
  opts: { includeRoot?: boolean; protectedPids?: number[]; protectedPgids?: number[] } = {},
): ProcessTreeSelection {
  const protectedPids = new Set([0, 1, ...(opts.protectedPids ?? [])]);
  const protectedPgids = new Set([0, 1, ...(opts.protectedPgids ?? [])]);
  const children = new Map<number, ProcEntry[]>();
  const byPid = new Map<number, ProcEntry>();
  for (const p of table) {
    byPid.set(p.pid, p);
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }

  const selected = new Map<number, ProcEntry>();
  const root = byPid.get(rootPid);
  if (opts.includeRoot && root && !protectedPids.has(root.pid)) selected.set(root.pid, root);
  // Breadth-first walk of the descendants. `seen` guards against a malformed table with a cycle.
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      if (!protectedPids.has(child.pid)) selected.set(child.pid, child);
    }
  }

  const pgids = new Set<number>();
  for (const p of selected.values()) {
    if (!protectedPgids.has(p.pgid)) pgids.add(p.pgid);
  }
  // Members of those groups that are no longer reachable through the parent links.
  for (const p of table) {
    if (!selected.has(p.pid) && pgids.has(p.pgid) && !protectedPids.has(p.pid)) selected.set(p.pid, p);
  }

  return { processes: [...selected.values()], pgids: [...pgids] };
}

/** Short, one-line description of what was signalled, for the task log. */
export function describeKilledProcesses(processes: ProcEntry[], max = 5): string {
  const shown = processes.slice(0, max).map((p) => {
    const cmd = p.command.replace(/\s+/g, " ").trim();
    return `${p.pid} ${cmd.length > 80 ? `${cmd.slice(0, 77)}…` : cmd}`;
  });
  const more = processes.length > max ? ` and ${processes.length - max} more` : "";
  return `${shown.join("; ")}${more}`;
}

// ── I/O ──────────────────────────────────────────────────────────────────────────────────────

function readProcTable(): ProcEntry[] | null {
  let names: string[];
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return null;
  }
  const out: ProcEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = parseProcStat(fs.readFileSync(`/proc/${name}/stat`, "utf8"));
      if (!stat) continue;
      let command = stat.comm;
      try {
        const cmdline = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
        if (cmdline) command = cmdline;
      } catch { /* keep comm */ }
      out.push({ pid: stat.pid, ppid: stat.ppid, pgid: stat.pgid, command });
    } catch {
      // The process exited between readdir and read.
    }
  }
  return out;
}

function readPsTable(): ProcEntry[] {
  try {
    const text = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,args="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
    const out: ProcEntry[] = [];
    for (const line of text.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s?(.*)$/.exec(line);
      if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] ?? "" });
    }
    return out;
  } catch {
    return [];
  }
}

/** A snapshot of every process on the machine (empty when it can't be read). */
export function readProcessTable(): ProcEntry[] {
  if (process.platform === "linux") {
    const table = readProcTable();
    if (table) return table;
  }
  return readPsTable();
}

function ownProcessGroup(table: ProcEntry[]): number | undefined {
  return table.find((p) => p.pid === process.pid)?.pgid;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but isn't ours — nothing we can do about it either way.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalSelection(sel: ProcessTreeSelection, signal: NodeJS.Signals): void {
  for (const pgid of sel.pgids) {
    try { process.kill(-pgid, signal); } catch { /* group already gone */ }
  }
  for (const p of sel.processes) {
    try { process.kill(p.pid, signal); } catch { /* already gone */ }
  }
}

export interface KillTreeOptions {
  /** Also kill `rootPid` itself (default true). False = only what it started. */
  includeRoot?: boolean;
  /** How long to wait after SIGTERM before SIGKILLing what's left (default 5s). */
  graceMs?: number;
  /** First signal to send (default SIGTERM). SIGKILL skips the follow-up. */
  signal?: NodeJS.Signals;
  /** Test seam: the process table to use instead of reading it. */
  table?: ProcEntry[];
}

/**
 * Snapshots `rootPid`'s process tree, sends it SIGTERM and, after `graceMs`, SIGKILLs whatever
 * survived. Returns (never throws) the processes that were signalled, as soon as the SIGTERM has
 * gone out; the SIGKILL follow-up runs on its own timer, which doesn't keep the worker alive
 * (`unref`).
 */
export function killProcessTree(rootPid: number | undefined, opts: KillTreeOptions = {}): ProcEntry[] {
  if (!rootPid) return [];
  const includeRoot = opts.includeRoot ?? true;
  const table = opts.table ?? readProcessTable();
  const own = ownProcessGroup(table);
  const sel = selectProcessTree(table, rootPid, {
    includeRoot,
    protectedPids: [process.pid],
    protectedPgids: own !== undefined ? [own] : [],
  });
  // No process table at all (exotic platform): still signal the root itself.
  if (includeRoot && !sel.processes.some((p) => p.pid === rootPid)) {
    sel.processes.unshift({ pid: rootPid, ppid: 0, pgid: 0, command: "" });
  }
  if (sel.processes.length === 0 && sel.pgids.length === 0) return [];
  const signal = opts.signal ?? "SIGTERM";
  signalSelection(sel, signal);
  if (signal === "SIGKILL") return sel.processes;
  const graceMs = opts.graceMs ?? 5000;
  const timer = setTimeout(() => {
    const survivors = sel.processes.filter((p) => isAlive(p.pid));
    // Groups are signalled again even when every known member is gone: a member may have
    // forked after the snapshot.
    signalSelection({ processes: survivors, pgids: sel.pgids }, "SIGKILL");
  }, graceMs);
  timer.unref?.();
  return sel.processes;
}

// ── Worker exit ──────────────────────────────────────────────────────────────────────────────

const trackedChildren = new Set<{ pid?: number }>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // `exit` handlers must be synchronous and no timer fires after them, so go straight to SIGKILL:
  // the worker is going away and the interrupted run is requeued and resumed from its workspace.
  process.once("exit", () => {
    for (const child of trackedChildren) {
      try { killProcessTree(child.pid, { includeRoot: true, signal: "SIGKILL" }); } catch { /* best effort */ }
    }
    trackedChildren.clear();
  });
}

/**
 * Remembers a spawned agent process until it exits, so a worker that exits mid-run (the
 * graceful shutdown ends in `process.exit()`) kills its whole tree instead of orphaning it.
 */
export function trackProcessTree(child: { pid?: number; once?: (event: string, cb: () => void) => unknown }): void {
  if (!child.pid) return;
  installExitHook();
  trackedChildren.add(child);
  child.once?.("close", () => trackedChildren.delete(child));
  child.once?.("error", () => trackedChildren.delete(child));
}
