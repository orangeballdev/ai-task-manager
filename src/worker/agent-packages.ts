// Worker half of agent packages (pure half: src/lib/agent-packages.ts): the pip/npm packages
// and files the user approved from an agent's tool request, installed into
// `<tools dir>/agent-packages/` so every later task (and every worker sharing the volume)
// reuses them. Reconciled from the `agent_packages` Setting by reconcileComponents(), one
// install at a time, with progress on the worker's heartbeat like plugin components.
//
//   agent-packages/python/   venv (--system-site-packages, made without pip and filled by the
//                            system pip: the image's Python has no ensurepip). Its bin/ goes
//                            first on PATH, so `python3` in an agent sees these packages.
//   agent-packages/node/     npm prefix; node_modules/.bin on PATH, NODE_PATH for require().
//   agent-packages/files/    downloaded files (CTM_AGENT_FILES_DIR).
//   agent-packages/.records/<id>.json   what's installed (missing = not installed).
import { agentBaseEnv } from "../lib/agent-env";
import fs from "fs";
import path from "path";
import {
  PACKAGE_STATUS_PREFIX,
  type DesiredAgentPackage,
  type DesiredAgentPackages,
} from "../lib/agent-packages";
import type { WorkerComponentStatus, WorkerComponentStatuses } from "../lib/plugin-components";
import { getToolsDir } from "../lib/tools-dir";
import { dirSize, downloadFile, runCommand } from "./install-helpers";

export interface PackageRecord {
  kind: DesiredAgentPackage["kind"];
  spec: string;
  name: string;
  installedAt: string;
  sizeBytes?: number;
  /** pip only: installed with the worker's PYTHONPATH cleared (see pipEnv()). Older records
   *  lack it and are reinstalled once, which fills in the dependencies they're missing. */
  depsInVenv?: boolean;
}

export function agentPackagesDir(): string {
  return path.join(getToolsDir(), "agent-packages");
}

export function agentFilesDir(): string {
  return path.join(agentPackagesDir(), "files");
}

const venvDir = () => path.join(agentPackagesDir(), "python");
const nodeDir = () => path.join(agentPackagesDir(), "node");
const recordsDir = () => path.join(agentPackagesDir(), ".records");
const recordPath = (id: string) => path.join(recordsDir(), `${id}.json`);

/** Failed installs by package id, so the same request isn't retried every poll. */
const failures = new Map<string, Extract<WorkerComponentStatus, { state: "failed" }>>();

export function readPackageRecords(): Record<string, PackageRecord> {
  const out: Record<string, PackageRecord> = {};
  let names: string[] = [];
  try { names = fs.readdirSync(recordsDir()); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(recordsDir(), n), "utf8")) as PackageRecord;
      if (rec && typeof rec.installedAt === "string") out[n.slice(0, -5)] = rec;
    } catch { /* ignore a half-written record */ }
  }
  return out;
}

export function packageFailure(id: string): string | null {
  return failures.get(id)?.error ?? null;
}

export type PackageAction =
  | { kind: "install"; id: string; pkg: DesiredAgentPackage }
  | { kind: "remove"; id: string; record: PackageRecord };

/** What to do to match the desired packages (an already-failed request isn't retried). */
export function planPackageActions(desired: DesiredAgentPackages, records: Record<string, PackageRecord>): PackageAction[] {
  for (const [id, f] of failures) if (desired[id]?.requestedAt !== f.requestedAt) failures.delete(id);
  const actions: PackageAction[] = [];
  for (const [id, pkg] of Object.entries(desired)) {
    if (failures.get(id)?.requestedAt === pkg.requestedAt) continue;
    const rec = records[id];
    if (rec?.spec !== pkg.spec || (pkg.kind === "pip" && !rec.depsInVenv)) actions.push({ kind: "install", id, pkg });
  }
  for (const [id, record] of Object.entries(records)) {
    if (!desired[id]) actions.push({ kind: "remove", id, record });
  }
  return actions;
}

function npmBin(): string {
  return path.join(path.dirname(process.execPath), "npm");
}

async function ensureVenv(): Promise<string> {
  const python = path.join(venvDir(), "bin", "python");
  if (!fs.existsSync(python)) {
    fs.mkdirSync(agentPackagesDir(), { recursive: true });
    await runCommand("python3", ["-m", "venv", "--without-pip", "--system-site-packages", venvDir()]);
  }
  return python;
}

// Without PYTHONPATH: the worker's points at the plugin components' package folders (Whisper's
// has typing_extensions, pyyaml, filelock, …), and pip would count those as already installed
// and leave them out of the venv. The packages then only import while that PYTHONPATH is set,
// and break when an agent sets its own or the component is removed.
function pipEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...agentBaseEnv(), PIP_DISABLE_PIP_VERSION_CHECK: "1" };
  delete env.PYTHONPATH;
  return env;
}

export async function installPackage(id: string, pkg: DesiredAgentPackage, step: (s: string) => void): Promise<boolean> {
  try {
    let sizeBytes: number | undefined;
    if (pkg.kind === "pip") {
      step(`Installing ${pkg.spec}…`);
      const python = await ensureVenv();
      await runCommand("python3", [
        "-m", "pip", "--python", python, "install", "--no-input", "--no-cache-dir", "--no-warn-script-location", pkg.spec,
      ], { env: pipEnv(), onLine: (l) => { if (/^(Collecting|Downloading|Installing)/.test(l)) step(l.slice(0, 140)); } });
    } else if (pkg.kind === "npm") {
      step(`Installing ${pkg.spec}…`);
      fs.mkdirSync(nodeDir(), { recursive: true });
      await runCommand(npmBin(), ["install", "--prefix", nodeDir(), "--no-audit", "--no-fund", pkg.spec]);
      sizeBytes = dirSize(path.join(nodeDir(), "node_modules", ...pkg.name.split("/")));
    } else {
      const dest = path.join(agentFilesDir(), pkg.name);
      fs.mkdirSync(agentFilesDir(), { recursive: true });
      await downloadFile([pkg.spec], dest, step, pkg.name);
      sizeBytes = fs.statSync(dest).size;
    }
    fs.mkdirSync(recordsDir(), { recursive: true });
    const record: PackageRecord = { kind: pkg.kind, spec: pkg.spec, name: pkg.name, installedAt: new Date().toISOString(), ...(sizeBytes !== undefined && { sizeBytes }), ...(pkg.kind === "pip" && { depsInVenv: true }) };
    fs.writeFileSync(recordPath(id), JSON.stringify(record, null, 2));
    failures.delete(id);
    return true;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`Installing ${pkg.spec} failed: ${error}`);
    failures.set(id, { state: "failed", error: error.slice(0, 600), requestedAt: pkg.requestedAt });
    return false;
  }
}

export async function removePackage(id: string, record: PackageRecord): Promise<void> {
  try {
    if (record.kind === "pip" && fs.existsSync(path.join(venvDir(), "bin", "python"))) {
      await runCommand("python3", ["-m", "pip", "--python", path.join(venvDir(), "bin", "python"), "uninstall", "-y", record.name], { env: pipEnv() });
    } else if (record.kind === "npm" && fs.existsSync(nodeDir())) {
      await runCommand(npmBin(), ["uninstall", "--prefix", nodeDir(), "--no-audit", "--no-fund", record.name]);
    } else if (record.kind === "file") {
      fs.rmSync(path.join(agentFilesDir(), record.name), { force: true });
    }
  } catch (err) {
    console.error(`Removing ${record.spec} failed (dropping it anyway):`, err);
  }
  fs.rmSync(recordPath(id), { force: true });
  failures.delete(id);
}

/** Heartbeat statuses for packages (keys prefixed with PACKAGE_STATUS_PREFIX). */
export function packageStatuses(active: { id: string; status: WorkerComponentStatus } | null): WorkerComponentStatuses {
  const out: WorkerComponentStatuses = {};
  for (const [id, rec] of Object.entries(readPackageRecords())) {
    out[PACKAGE_STATUS_PREFIX + id] = { state: "installed", installedAt: rec.installedAt, version: rec.spec, ...(rec.sizeBytes !== undefined && { sizeBytes: rec.sizeBytes }) };
  }
  for (const [id, f] of failures) out[PACKAGE_STATUS_PREFIX + id] ??= f;
  if (active?.id.startsWith(PACKAGE_STATUS_PREFIX)) out[active.id] = active.status;
  return out;
}

/** PATH / env entries for installed agent packages (after the plugin components'). */
export function packagesEnvironment(): { path: string[]; env: Record<string, string> } {
  const paths: string[] = [];
  const env: Record<string, string> = {};
  const records = Object.values(readPackageRecords());
  if (records.some((r) => r.kind === "pip") && fs.existsSync(path.join(venvDir(), "bin"))) paths.push(path.join(venvDir(), "bin"));
  if (records.some((r) => r.kind === "npm")) {
    paths.push(path.join(nodeDir(), "node_modules", ".bin"));
    env.NODE_PATH = path.join(nodeDir(), "node_modules");
  }
  env.CTM_AGENT_FILES_DIR = agentFilesDir();
  return { path: paths, env };
}

/** The installed packages, as the prompt describes them. */
export function installedPackagesForPrompt(): DesiredAgentPackage[] {
  return Object.values(readPackageRecords()).map((r) => ({ kind: r.kind, spec: r.spec, name: r.name, requestedAt: r.installedAt }));
}
