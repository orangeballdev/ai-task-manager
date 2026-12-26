// Worker capabilities: which tools a worker has (ffmpeg, whisper, …), whether a workload's
// plugin is ready to run anywhere, and why a queued task isn't being picked up. Pure — the
// worker probes (src/worker/capabilities.ts) and writes WorkerHeartbeat rows; the app reads them.
import { getWorkloadPlugin, WORKLOAD_PLUGINS, workloadDisabledMessage } from "../plugins/registry";
import type { WorkloadManifest } from "../plugins/types";

/** How often a worker re-probes its capabilities and rewrites its whole heartbeat row. */
export const HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000;
/** How often a worker touches its heartbeat's lastSeenAt between those probes (cheap). */
export const HEARTBEAT_PING_MS = 5 * 1000;
/**
 * A heartbeat older than this means the worker is gone, and other workers requeue the tasks
 * it left running. Nine missed pings: long enough that a briefly busy event loop doesn't make a
 * live worker look dead (its task would then run twice), short enough that a crashed worker's
 * tasks are back in the queue within about a minute.
 */
export const HEARTBEAT_STALE_MS = 45 * 1000;

export interface HeartbeatLike {
  id: string;
  hostname: string;
  imageTag?: string | null;
  version?: string | null;
  capabilities: string | string[];
  lastSeenAt: Date | string;
}

export function heartbeatCapabilities(hb: Pick<HeartbeatLike, "capabilities">): string[] {
  if (Array.isArray(hb.capabilities)) return hb.capabilities;
  try {
    const v = JSON.parse(hb.capabilities);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function isHeartbeatLive(hb: Pick<HeartbeatLike, "lastSeenAt">, now: Date): boolean {
  return now.getTime() - new Date(hb.lastSeenAt).getTime() <= HEARTBEAT_STALE_MS;
}

export function liveHeartbeats<T extends HeartbeatLike>(heartbeats: T[], now: Date): T[] {
  return heartbeats.filter((hb) => isHeartbeatLive(hb, now));
}

/** Capabilities a plugin requires that `have` lacks. */
export function missingCapabilities(plugin: Pick<WorkloadManifest, "requires">, have: Iterable<string>): string[] {
  const set = new Set(have);
  return plugin.requires.filter((c) => !set.has(c));
}

/**
 * The workloads *this* worker may pick up: enabled and every requirement in its own
 * capabilities. Feeds runnableTaskWhere().
 */
export function runnableWorkloads(
  enabled: Record<string, boolean>,
  capabilities: Iterable<string>,
  plugins: readonly WorkloadManifest[] = WORKLOAD_PLUGINS,
): string[] {
  const have = new Set(capabilities);
  return plugins.filter((p) => enabled[p.id] && p.requires.every((c) => have.has(c))).map((p) => p.id);
}

export type PluginReadiness =
  | { state: "disabled" }
  | { state: "ready"; workers: number }
  | { state: "no-worker" }
  | { state: "missing"; missing: string[] };

/**
 * Readiness shown in Settings → Plugins. "ready" = some live worker has everything; else
 * "missing" names the capabilities no single live worker has (the best worker's gaps).
 */
export function pluginReadiness(
  plugin: WorkloadManifest,
  enabled: boolean,
  heartbeats: HeartbeatLike[],
  now: Date,
): PluginReadiness {
  if (!enabled) return { state: "disabled" };
  const live = liveHeartbeats(heartbeats, now);
  if (live.length === 0) return plugin.requires.length === 0 ? { state: "no-worker" } : { state: "missing", missing: plugin.requires };
  let best: string[] | null = null;
  let ready = 0;
  for (const hb of live) {
    const miss = missingCapabilities(plugin, heartbeatCapabilities(hb));
    if (miss.length === 0) ready++;
    if (!best || miss.length < best.length) best = miss;
  }
  if (ready > 0) return { state: "ready", workers: ready };
  return { state: "missing", missing: best ?? plugin.requires };
}

export function readinessLabel(r: PluginReadiness): string {
  switch (r.state) {
    case "disabled": return "Disabled";
    case "ready": return "Ready";
    case "no-worker": return "Enabled, but no worker is running";
    case "missing": return `Enabled, but no worker has ${r.missing.join(", ")} yet`;
  }
}

const QUEUED = new Set(["pending", "paused", "throttled"]);

/**
 * Why a queued task isn't being picked up for workload reasons, or null when nothing in its
 * workload stands in the way (it may still be waiting for a slot, a schedule or a dependency).
 */
export function explainWhyNotRunnable(
  task: { status: string; workload?: string | null; reviewOnly?: boolean; isRecurringTemplate?: boolean },
  ctx: { enabled: Record<string, boolean>; heartbeats: HeartbeatLike[]; now: Date },
): string | null {
  if (!QUEUED.has(task.status) || task.reviewOnly || task.isRecurringTemplate) return null;
  const id = task.workload || "coding";
  const plugin = getWorkloadPlugin(id);
  if (!plugin) return `Unknown workload '${id}': no worker can run it.`;
  if (!ctx.enabled[plugin.id]) return workloadDisabledMessage(plugin.id);
  if (plugin.requires.length === 0) return null;
  const live = liveHeartbeats(ctx.heartbeats, ctx.now);
  if (live.length === 0) return `Waiting for a worker with ${plugin.requires.join(", ")}`;
  const readiness = pluginReadiness(plugin, true, live, ctx.now);
  if (readiness.state === "missing") return `Waiting for a worker with ${readiness.missing.join(", ")}`;
  return null;
}

/** Short badge for the board card ("Workload disabled" / "Waiting for a worker"). */
export function waitingBadge(reason: string | null): string | null {
  if (!reason) return null;
  if (/disabled/.test(reason)) return "Workload disabled";
  if (/Waiting for a worker/.test(reason)) return "Waiting for a worker";
  return "Can't run";
}

export interface DeploymentHint {
  kind: "compose" | "helm" | "bare-metal";
}

/** A command to copy, optionally labelled with where it applies ("Debian / Ubuntu"). */
export interface SetupCommand {
  label?: string;
  command: string;
}

/** One numbered setup step: what to do (inline `code` allowed), its commands, and a caveat. */
export interface SetupStep {
  text: string;
  commands: SetupCommand[];
  note?: string;
}

/**
 * Steps to install a workload's required tools by hand. Docker Compose and Helm installs
 * download them from Settings → Plugins instead (src/lib/plugin-components.ts), so only a
 * bare-metal worker — which may prefer its package manager — gets manual steps.
 */
export function enableInstructions(plugin: WorkloadManifest, kind: DeploymentHint["kind"]): SetupStep[] {
  if (plugin.requires.length === 0) return [];
  switch (kind) {
    case "compose":
    case "helm":
      return [];
    case "bare-metal": {
      const probes = plugin.probes ?? [];
      const uniq = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))];
      const apt = uniq(probes.map((p) => p.install.apt));
      const brew = uniq(probes.map((p) => p.install.brew));
      const casks = uniq(probes.map((p) => p.install.brewCask));
      const mac = [
        ...(brew.length ? [`brew install ${brew.join(" ")}`] : []),
        ...(casks.length ? [`brew install --cask ${casks.join(" ")}`] : []),
      ].join(" && ");
      const steps: SetupStep[] = [];
      if (apt.length || mac) {
        const names = probes.filter((p) => p.install.apt || p.install.brew || p.install.brewCask).map((p) => p.label);
        steps.push({
          text: `Install ${uniq(names).join(", ")} with your package manager`,
          commands: [
            ...(apt.length ? [{ label: "Debian / Ubuntu", command: `sudo apt-get install -y ${apt.join(" ")}` }] : []),
            ...(mac ? [{ label: "macOS (Homebrew)", command: mac }] : []),
          ],
        });
      }
      for (const p of probes) {
        if (!p.install.commands?.length && !(p.install.note && !p.install.apt && !p.install.brew && !p.install.brewCask)) continue;
        steps.push({
          text: `Install ${p.label}`,
          commands: (p.install.commands ?? []).map((command) => ({ command })),
          note: p.install.note,
        });
      }
      steps.push({
        text: "The worker checks for new tools every couple of minutes; restart it (`npm run worker`) to pick them up at once",
        commands: [],
      });
      return steps;
    }
  }
}

/**
 * How this install is deployed, from `AI_TASK_MANAGER_DEPLOYMENT` (set by docker-compose.yml
 * and the Helm chart); anything else is a bare-metal `npm run worker` install. Decides which
 * enableInstructions() the readiness panel shows first.
 */
export function detectDeployment(env: Record<string, string | undefined>): DeploymentHint["kind"] {
  const v = env.AI_TASK_MANAGER_DEPLOYMENT?.trim().toLowerCase();
  if (v === "compose" || v === "docker") return "compose";
  if (v === "helm" || v === "kubernetes" || v === "k8s") return "helm";
  return "bare-metal";
}
