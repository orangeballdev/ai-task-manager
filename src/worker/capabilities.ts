// Worker capability probing + heartbeat. Each worker probes the toolchain every plugin
// declares (src/plugins/*/manifest.ts `probes`) at startup and every HEARTBEAT_INTERVAL_MS,
// and upserts its WorkerHeartbeat row. The pick-up query only takes tasks whose workload's
// `requires` are all in this worker's capabilities (runnableWorkloads()).
import { spawn } from "child_process";
import os from "os";
import { allCapabilityProbes } from "../plugins/registry";
import { getBuildInfo } from "../lib/build-info";
import type { CapabilityProbe } from "../plugins/types";

/**
 * Stable worker id: WORKER_ID env, else the hostname (a container's hostname is unique and
 * survives a restart, so a restarted worker recognises the tasks it was running). Set
 * WORKER_ID explicitly when running several `npm run worker` processes on one machine.
 */
export const WORKER_ID = process.env.WORKER_ID?.trim() || os.hostname();

export function probeOne(probe: Pick<CapabilityProbe, "command" | "args">, timeoutMs = 15_000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    try {
      const child = spawn(probe.command, probe.args, { stdio: "ignore" });
      const timer = setTimeout(() => { child.kill("SIGKILL"); done(false); }, timeoutMs);
      child.on("error", () => { clearTimeout(timer); done(false); });
      child.on("exit", (code) => { clearTimeout(timer); done(code === 0); });
    } catch {
      done(false);
    }
  });
}

/** Probes every declared capability; returns the ids that are present. */
export async function probeCapabilities(probes: CapabilityProbe[] = allCapabilityProbes()): Promise<string[]> {
  const results = await Promise.all(probes.map(async (p) => ((await probeOne(p)) ? p.id : null)));
  return results.filter((x): x is string => Boolean(x)).sort();
}

/** Re-checks just these capability ids right now (pre-flight before spawning an agent). */
export async function missingRequiredNow(required: string[]): Promise<string[]> {
  const probes = allCapabilityProbes().filter((p) => required.includes(p.id));
  const missing: string[] = [];
  for (const id of required) {
    const probe = probes.find((p) => p.id === id);
    if (!probe || !(await probeOne(probe))) missing.push(id);
  }
  return missing;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function writeHeartbeat(prisma: any, capabilities: string[], components: object = {}): Promise<void> {
  const build = getBuildInfo();
  // build.version is the image's sha- tag (null for a local build).
  const imageTag = build.version ?? null;
  const data = {
    hostname: os.hostname(),
    imageTag,
    version: build.commit?.slice(0, 12) ?? null,
    capabilities: JSON.stringify(capabilities),
    components: JSON.stringify(components),
    lastSeenAt: new Date(),
  };
  await prisma.workerHeartbeat.upsert({ where: { id: WORKER_ID }, create: { id: WORKER_ID, ...data }, update: data });
  // Forget workers that have been gone for a week.
  await prisma.workerHeartbeat.deleteMany({ where: { lastSeenAt: { lt: new Date(Date.now() - 7 * 24 * 3600 * 1000) } } });
}
