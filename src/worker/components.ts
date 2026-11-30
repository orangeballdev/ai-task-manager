// Worker half of downloadable plugin components (pure half: src/lib/plugin-components.ts).
//
// Every poll the worker reads the `plugin_components` Setting (what the user asked for in
// Settings → Plugins), compares it with what's in the tools dir, and installs or removes
// components to match, one at a time. Progress and failures are reported on this worker's
// WorkerHeartbeat row (`components`), which the settings page polls.
//
// Installed components are put on the worker's own PATH (and PYTHONPATH / env vars), which
// the capability probes and every agent the worker spawns inherit. Several workers may share
// one tools dir (compose/Helm put it on the data volume), so an install takes a lock file and
// a worker that finds one waits for the other to finish rather than downloading twice.
import fs from "fs";
import os from "os";
import path from "path";
import { COMPONENT_INSTALLERS } from "../plugins/runtime";
import type { InstalledComponent } from "../plugins/runtime-types";
import {
  PLUGIN_COMPONENTS_SETTING,
  allComponents,
  parseDesiredComponents,
  planComponentActions,
  type LocalInstall,
  type WorkerComponentStatus,
  type WorkerComponentStatuses,
} from "../lib/plugin-components";
import { getToolsDir } from "../lib/tools-dir";
import { AGENT_PACKAGES_SETTING, PACKAGE_STATUS_PREFIX, parseDesiredPackages } from "../lib/agent-packages";
import { installPackage, packageStatuses, packagesEnvironment, planPackageActions, readPackageRecords, removePackage } from "./agent-packages";
import { dirSize } from "./install-helpers";
import { WORKER_ID } from "./capabilities";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

const RECORD_FILE = ".installed.json";
/** A lock older than this is from a worker that died mid-install. */
const STALE_LOCK_MS = 3 * 60 * 60 * 1000;

const BASE_PATH = process.env.PATH ?? "";
const BASE_PYTHONPATH = process.env.PYTHONPATH ?? "";
let appliedEnvKeys = new Set<string>();

/** Failed installs (by component id), kept so the same request isn't retried every poll. */
const failures = new Map<string, Extract<WorkerComponentStatus, { state: "failed" }>>();
/** The component being worked on right now, if any. */
let active: { id: string; status: WorkerComponentStatus } | null = null;
let reconciling = false;
let lastPublishAt = 0;

function componentDir(id: string): string {
  return path.join(getToolsDir(), id);
}

export function readInstalled(id: string): InstalledComponent | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(componentDir(id), RECORD_FILE), "utf8"));
    return raw && typeof raw.installedAt === "string" ? (raw as InstalledComponent) : null;
  } catch {
    return null;
  }
}

function localInstalls(): Record<string, LocalInstall | undefined> {
  const out: Record<string, LocalInstall | undefined> = {};
  for (const { component } of allComponents()) {
    const rec = readInstalled(component.id);
    if (rec) out[component.id] = { option: rec.option, options: rec.options };
  }
  return out;
}

/** This worker's view of every component, for its heartbeat. */
export function currentComponentStatuses(): WorkerComponentStatuses {
  const out: WorkerComponentStatuses = {};
  for (const { component } of allComponents()) {
    const id = component.id;
    if (active?.id === id) { out[id] = active.status; continue; }
    const rec = readInstalled(id);
    if (rec) {
      out[id] = { state: "installed", installedAt: rec.installedAt, ...(rec.version && { version: rec.version }), ...(rec.option && { option: rec.option }), ...(rec.options && { options: rec.options }), ...(rec.sizeBytes !== undefined && { sizeBytes: rec.sizeBytes }) };
      continue;
    }
    const failed = failures.get(id);
    if (failed) { out[id] = failed; continue; }
    const reason = COMPONENT_INSTALLERS[id]?.unsupportedReason?.(process.platform, process.arch);
    if (reason) out[id] = { state: "unsupported", reason };
  }
  return { ...out, ...packageStatuses(active) };
}

/**
 * Puts every installed component on this process's PATH/PYTHONPATH/env, which the probes and
 * all agent spawns inherit. Idempotent; call after any install or removal.
 */
export function applyToolsEnvironment(): void {
  const paths: string[] = [];
  const pythonPaths: string[] = [];
  const env: Record<string, string> = {};
  for (const { component } of allComponents()) {
    const installer = COMPONENT_INSTALLERS[component.id];
    const rec = readInstalled(component.id);
    if (!installer || !rec) continue;
    const e = installer.environment(componentDir(component.id), rec);
    paths.push(...(e.path ?? []));
    pythonPaths.push(...(e.pythonPath ?? []));
    Object.assign(env, e.env ?? {});
  }
  // Packages approved from agents' tool requests come after the plugins' own tools.
  const pkgEnv = packagesEnvironment();
  paths.push(...pkgEnv.path);
  Object.assign(env, pkgEnv.env);
  process.env.PATH = [...paths, BASE_PATH].filter(Boolean).join(path.delimiter);
  const py = [...pythonPaths, BASE_PYTHONPATH].filter(Boolean).join(path.delimiter);
  if (py) process.env.PYTHONPATH = py; else delete process.env.PYTHONPATH;
  for (const key of appliedEnvKeys) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  appliedEnvKeys = new Set(Object.keys(env));
}

/** At worker start: lets installers refresh what they wrote (e.g. a wrapper script after an upgrade). */
export function refreshInstalledComponents(appDir: string = process.cwd()): void {
  for (const { component } of allComponents()) {
    const installer = COMPONENT_INSTALLERS[component.id];
    const rec = readInstalled(component.id);
    if (!installer?.refresh || !rec) continue;
    try {
      installer.refresh(componentDir(component.id), appDir, rec);
    } catch (err) {
      console.error(`Couldn't refresh ${component.label}:`, err);
    }
  }
}

/** Extra per-component lines for the agent's "Installed tools" prompt section. */
export function componentPromptDetails(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const { component } of allComponents()) {
    const installer = COMPONENT_INSTALLERS[component.id];
    const rec = readInstalled(component.id);
    if (installer?.promptDetail && rec) {
      try { out[component.id] = installer.promptDetail(componentDir(component.id), rec); } catch { /* optional */ }
    }
  }
  return out;
}

async function publish(prisma: PrismaLike, force = false): Promise<void> {
  if (!force && Date.now() - lastPublishAt < 2000) return;
  lastPublishAt = Date.now();
  try {
    await prisma.workerHeartbeat.updateMany({ where: { id: WORKER_ID }, data: { components: JSON.stringify(currentComponentStatuses()) } });
  } catch (err) {
    console.error("Couldn't report component status:", err);
  }
}

type LockResult = { ok: true; release: () => void } | { ok: false; holder: string };

function acquireLock(id: string): LockResult {
  const tools = getToolsDir();
  fs.mkdirSync(tools, { recursive: true });
  const file = path.join(tools, `.${id}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, JSON.stringify({ worker: WORKER_ID, host: os.hostname(), pid: process.pid, at: new Date().toISOString() }));
      fs.closeSync(fd);
      return { ok: true, release: () => fs.rmSync(file, { force: true }) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let holder = "another worker";
      try {
        const info = JSON.parse(fs.readFileSync(file, "utf8")) as { worker?: string; at?: string; pid?: number };
        holder = info.worker ?? holder;
        const stale = !info.at || Date.now() - new Date(info.at).getTime() > STALE_LOCK_MS
          // Our own leftover from before a restart.
          || (info.worker === WORKER_ID && info.pid !== process.pid);
        if (stale) { fs.rmSync(file, { force: true }); continue; }
      } catch {
        fs.rmSync(file, { force: true });
        continue;
      }
      return { ok: false, holder };
    }
  }
  return { ok: false, holder: "another worker" };
}

async function install(prisma: PrismaLike, id: string, option: string | undefined, requestedAt: string, label: string): Promise<boolean> {
  const installer = COMPONENT_INSTALLERS[id];
  if (!installer) return false;
  const lock = acquireLock(id);
  const startedAt = new Date().toISOString();
  // Another worker sharing this tools dir is on it (its heartbeat shows the progress); once
  // it writes the install record, the next poll finds it installed here too.
  if (!lock.ok) return false;
  const dir = componentDir(id);
  const previous = readInstalled(id);
  const setStep = (step: string) => {
    active = { id, status: { state: "installing", step, requestedAt, startedAt } };
    void publish(prisma);
  };
  try {
    failures.delete(id);
    setStep("Starting…");
    await publish(prisma, true);
    console.log(`Installing ${label}${option ? ` (${option})` : ""} into ${dir}`);
    if (!previous) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
    } else {
      // Changing the option re-runs the installer over the existing install; its record
      // goes away until it finishes, so a crash half way is retried rather than trusted.
      fs.rmSync(path.join(dir, RECORD_FILE), { force: true });
    }
    const result = await installer.install({ dir, option, appDir: process.cwd(), previous, step: setStep });
    setStep("Finishing…");
    const record: InstalledComponent = { ...result, installedAt: new Date().toISOString(), sizeBytes: dirSize(dir) };
    fs.writeFileSync(path.join(dir, RECORD_FILE), JSON.stringify(record, null, 2));
    console.log(`Installed ${label}${record.version ? ` (${record.version})` : ""}`);
    return true;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`Installing ${label} failed: ${error}`);
    failures.set(id, { state: "failed", error: error.slice(0, 600), requestedAt });
    if (!previous) fs.rmSync(dir, { recursive: true, force: true });
    return false;
  } finally {
    lock.release();
    active = null;
    applyToolsEnvironment();
    await publish(prisma, true);
  }
}

async function remove(prisma: PrismaLike, id: string, label: string): Promise<void> {
  active = { id, status: { state: "removing" } };
  await publish(prisma, true);
  try {
    fs.rmSync(componentDir(id), { recursive: true, force: true });
    failures.delete(id);
    console.log(`Removed ${label}`);
  } catch (err) {
    console.error(`Removing ${label} failed:`, err);
  } finally {
    active = null;
    applyToolsEnvironment();
    await publish(prisma, true);
  }
}

/**
 * Brings this worker's components in line with the `plugin_components` Setting. Safe to call
 * every poll: it returns at once while a previous call is still working. `onChanged` runs
 * after anything was installed or removed (re-probe capabilities, refresh the heartbeat).
 */
export async function reconcileComponents(prisma: PrismaLike, onChanged: () => Promise<void>): Promise<void> {
  if (reconciling) return;
  reconciling = true;
  try {
    const row = await prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } });
    const desired = parseDesiredComponents(row?.value);
    const actions = planComponentActions(desired, localInstalls(), currentComponentStatuses());
    // A failure for a request the user has since replaced (Retry) no longer applies.
    for (const [id, f] of failures) if (desired[id]?.requestedAt !== f.requestedAt) failures.delete(id);
    const pkgRow = await prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } });
    const pkgActions = planPackageActions(parseDesiredPackages(pkgRow?.value), readPackageRecords());
    if (actions.length === 0 && pkgActions.length === 0) return;
    const labels = new Map(allComponents().map((c) => [c.component.id, c.component.label]));
    let changed = false;
    for (const action of actions) {
      const label = labels.get(action.componentId) ?? action.componentId;
      if (action.kind === "install") {
        if (await install(prisma, action.componentId, action.option, action.requestedAt, label)) changed = true;
      } else {
        await remove(prisma, action.componentId, label);
        changed = true;
      }
    }
    for (const action of pkgActions) {
      const key = PACKAGE_STATUS_PREFIX + action.id;
      if (action.kind === "install") {
        const startedAt = new Date().toISOString();
        const setStep = (step: string) => {
          active = { id: key, status: { state: "installing", step, requestedAt: action.pkg.requestedAt, startedAt } };
          void publish(prisma);
        };
        setStep("Starting…");
        await publish(prisma, true);
        if (await installPackage(action.id, action.pkg, setStep)) changed = true;
      } else {
        active = { id: key, status: { state: "removing" } };
        await publish(prisma, true);
        await removePackage(action.id, action.record);
        changed = true;
      }
      active = null;
      applyToolsEnvironment();
      await publish(prisma, true);
    }
    if (changed) await onChanged();
  } catch (err) {
    console.error("Component reconcile failed:", err);
  } finally {
    reconciling = false;
  }
}
