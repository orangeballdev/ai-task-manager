import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { WORKLOAD_PLUGINS } from "@/plugins/registry";
import { getEnabledPlugins, listHeartbeats, setPluginEnabled } from "@/lib/workload-settings";
import { PLUGIN_COMPONENTS_SETTING, applyComponentRequest, parseDesiredComponents } from "@/lib/plugin-components";
import { detectDeployment, pluginReadiness } from "@/lib/capabilities";
import { buildWorkloadsOverview } from "@/lib/workloads-overview";

// GET /api/workloads — every workload plugin with its enabled state, requirements and
// readiness (from the workers' heartbeats), the enable steps for this deployment, and
// the workers themselves. Backs Settings → Plugins, the new-task form's workload
// picker and the health page; MCP get_plugin_status reads the same buildWorkloadsOverview().
async function loadDesired() {
  const row = await prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } });
  return parseDesiredComponents(row?.value);
}

export async function GET() {
  const [enabled, heartbeats, desired] = await Promise.all([getEnabledPlugins(prisma), listHeartbeats(prisma), loadDesired()]);
  return NextResponse.json(buildWorkloadsOverview({
    plugins: WORKLOAD_PLUGINS,
    enabled,
    heartbeats,
    desired,
    now: new Date(),
    deployment: detectDeployment(process.env),
  }));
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
