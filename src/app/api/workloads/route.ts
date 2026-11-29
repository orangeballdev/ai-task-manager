import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { WORKLOAD_PLUGINS, shouldShowWorkloadPicker } from "@/plugins/registry";
import { getEnabledPlugins, listHeartbeats, setPluginEnabled } from "@/lib/workload-settings";
import {
  PLUGIN_COMPONENTS_SETTING,
  applyComponentRequest,
  parseDesiredComponents,
  pluginComponentViews,
  parseWorkerComponentStatuses,
} from "@/lib/plugin-components";
import {
  detectDeployment,
  enableInstructions,
  heartbeatCapabilities,
  isHeartbeatLive,
  pluginReadiness,
  readinessLabel,
} from "@/lib/capabilities";

// GET /api/workloads — every workload plugin with its enabled state, requirements and
// readiness (from the workers' heartbeats), the enable steps for this deployment, and
// the workers themselves. Backs Settings → Plugins, the new-task form's workload
// picker and the health page.
async function loadDesired() {
  const row = await prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } });
  return parseDesiredComponents(row?.value);
}

export async function GET() {
  const [enabled, heartbeats, desired] = await Promise.all([getEnabledPlugins(prisma), listHeartbeats(prisma), loadDesired()]);
  const now = new Date();
  const deployment = detectDeployment(process.env);
  return NextResponse.json({
    deployment,
    showPicker: shouldShowWorkloadPicker(enabled),
    plugins: WORKLOAD_PLUGINS.map((p) => {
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
        requiresLabels: p.requires.map((id) => p.probes?.find((pr) => pr.id === id)?.label ?? id),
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
      id: hb.id,
      hostname: hb.hostname,
      imageTag: hb.imageTag ?? null,
      version: hb.version ?? null,
      capabilities: heartbeatCapabilities(hb),
      components: parseWorkerComponentStatuses(hb.components),
      lastSeenAt: new Date(hb.lastSeenAt).toISOString(),
      live: isHeartbeatLive(hb, now),
    })),
  });
}

// PUT /api/workloads { id, enabled } — turn an optional plugin on or off. Enabling seeds
// its starter teams (once ever). Existing tasks are never touched. A plugin whose required
// tools no live worker has can't be turned on: download them first (or pass `force: true`,
// e.g. to turn it on before the first worker has started).
//
// PUT /api/workloads { componentId, action: "install" | "remove", option? } — asks the
// workers to download (or delete) one of a plugin's components; see src/lib/plugin-components.ts.
export async function PUT(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as
    | { id?: unknown; enabled?: unknown; force?: unknown; componentId?: unknown; action?: unknown; option?: unknown }
    | null;
  if (body && body.componentId !== undefined) {
    const result = applyComponentRequest(await loadDesired(), { componentId: body.componentId, action: body.action, option: body.option }, new Date());
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    const value = JSON.stringify(result.desired);
    await prisma.setting.upsert({ where: { key: PLUGIN_COMPONENTS_SETTING }, create: { key: PLUGIN_COMPONENTS_SETTING, value }, update: { value } });
    return NextResponse.json({ ok: true });
  }
  if (!body || typeof body.id !== "string" || typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "Body must be { id: string, enabled: boolean } or { componentId, action }." }, { status: 400 });
  }
  const plugin = WORKLOAD_PLUGINS.find((p) => p.id === body.id);
  if (body.enabled && plugin && plugin.requires.length > 0 && body.force !== true) {
    const readiness = pluginReadiness(plugin, true, await listHeartbeats(prisma), new Date());
    if (readiness.state === "missing") {
      const needed = (plugin.components ?? []).filter((c) => c.required).map((c) => c.label);
      return NextResponse.json({
        error: `${plugin.label} needs ${needed.length ? needed.join(", ") : readiness.missing.join(", ")} on a worker first. Download ${needed.length > 1 ? "them" : "it"} below, then turn the plugin on.`,
      }, { status: 409 });
    }
  }
  const result = await setPluginEnabled(prisma, body.id, body.enabled);
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: 400 });
  return NextResponse.json(result);
}
