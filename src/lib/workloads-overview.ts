// What Settings → Plugins (and its Workers panel) shows, as one pure function: every workload
// plugin with its enabled state, readiness and downloads, plus the workers' heartbeats. Used by
// GET /api/workloads and MCP get_plugin_status, so both always say the same thing. The DB reads
// (enabled map, heartbeats, desired downloads) happen in the callers.
import type { WorkloadManifest } from "@/plugins/types";
import { shouldShowWorkloadPicker } from "@/plugins/registry";
import {
  enableInstructions,
  heartbeatCapabilities,
  isHeartbeatLive,
  pluginReadiness,
  readinessLabel,
  type DeploymentHint,
  type HeartbeatLike,
} from "@/lib/capabilities";
import {
  parseWorkerComponentStatuses,
  pluginComponentViews,
  type DesiredComponents,
  type HeartbeatWithComponents,
} from "@/lib/plugin-components";

export interface WorkloadsOverviewInput {
  plugins: readonly WorkloadManifest[];
  enabled: Record<string, boolean>;
  heartbeats: (HeartbeatWithComponents & { id?: string; hostname?: string; imageTag?: string | null; version?: string | null })[];
  desired: DesiredComponents;
  now: Date;
  deployment: DeploymentHint["kind"];
}

/** The GET /api/workloads body. */
export function buildWorkloadsOverview({ plugins, enabled, heartbeats, desired, now, deployment }: WorkloadsOverviewInput) {
  return {
    deployment,
    showPicker: shouldShowWorkloadPicker(enabled),
    plugins: plugins.map((p) => {
      const readiness = pluginReadiness(p, enabled[p.id], heartbeats, now);
      return {
        id: p.id,
        label: p.label,
        icon: p.icon,
        description: p.description,
        version: p.version,
        core: p.core,
        defaultEnabled: p.defaultEnabled,
        enabled: enabled[p.id],
        requires: p.requires,
        requiresLabels: p.requires.map((id) => capabilityLabel(p, id)),
        components: pluginComponentViews(p, desired, heartbeats, now),
        starterTeams: (p.starterTeams ?? []).map((t) => t.name),
        readiness,
        readinessLabel: readinessLabel(readiness),
        ready: readiness.state === "ready" || (readiness.state === "no-worker" && p.requires.length === 0),
        // Whether a live worker has everything it needs, enabled or not (gates the Enable switch).
        toolsReady: p.requires.length === 0 || pluginReadiness(p, true, heartbeats, now).state === "ready",
        instructions: {
          compose: enableInstructions(p, "compose"),
          helm: enableInstructions(p, "helm"),
          "bare-metal": enableInstructions(p, "bare-metal"),
        },
      };
    }),
    workers: heartbeats.map((hb) => ({
      id: hb.id ?? "",
      hostname: hb.hostname ?? "",
      imageTag: hb.imageTag ?? null,
      version: hb.version ?? null,
      capabilities: heartbeatCapabilities(hb),
      components: parseWorkerComponentStatuses(hb.components),
      lastSeenAt: new Date(hb.lastSeenAt).toISOString(),
      live: isHeartbeatLive(hb as HeartbeatLike, now),
    })),
  };
}

export type WorkloadsOverview = ReturnType<typeof buildWorkloadsOverview>;

function capabilityLabel(plugin: WorkloadManifest, id: string): string {
  return plugin.probes?.find((pr) => pr.id === id)?.label ?? id;
}

/** Component statuses that mean "a worker has it". */
const PRESENT = new Set(["installed", "system"]);

/**
 * MCP get_plugin_status: the same data, trimmed to what an assistant needs to answer "is the
 * Video plugin ready, and what's missing?" — no setup commands, no UI-only fields.
 */
export function pluginStatusReport(overview: WorkloadsOverview, plugins: readonly WorkloadManifest[], onlyPlugin?: string) {
  const byId = new Map(plugins.map((p) => [p.id, p]));
  const rows = overview.plugins.filter((p) => !onlyPlugin || p.id === onlyPlugin);
  return {
    plugins: rows.map((p) => {
      const manifest = byId.get(p.id);
      const missing = p.readiness.state === "missing" ? p.readiness.missing : [];
      const tools = p.components.map((c) => ({
        id: c.id,
        label: c.label,
        purpose: c.purpose,
        required: c.required,
        recommended: c.recommended,
        status: c.status,
        ...(c.detail && { detail: c.detail }),
        ...(c.installedOption && { installedOption: c.installedOption }),
        ...(c.sizeBytes !== null && { sizeBytes: c.sizeBytes }),
      }));
      return {
        id: p.id,
        label: p.label,
        version: p.version,
        core: p.core,
        enabled: p.enabled,
        ready: p.ready,
        readiness: p.readiness.state,
        readinessLabel: p.readinessLabel,
        ...(p.readiness.state === "ready" && { readyWorkers: p.readiness.workers }),
        requires: p.requires.map((id, i) => ({ id, label: p.requiresLabels[i] })),
        missingCapabilities: missing.map((id) => ({ id, label: manifest ? capabilityLabel(manifest, id) : id })),
        // Required downloads no live worker has yet: what the user must add in Settings → Plugins.
        missingTools: p.components.filter((c) => c.required && !PRESENT.has(c.status)).map((c) => c.label),
        tools,
      };
    }),
    workers: overview.workers.map((w) => ({
      hostname: w.hostname,
      live: w.live,
      lastSeenAt: w.lastSeenAt,
      version: w.version,
      imageTag: w.imageTag,
      capabilities: w.capabilities,
      tools: Object.fromEntries(
        Object.entries(w.components).map(([id, s]) => [id, {
          state: s.state,
          ...(s.state === "installed" && s.version && { version: s.version }),
          ...(s.state === "installed" && s.option && { option: s.option }),
          ...(s.state === "installing" && { step: s.step }),
          ...(s.state === "failed" && { error: s.error }),
          ...(s.state === "unsupported" && { reason: s.reason }),
        }]),
      ),
    })),
  };
}
