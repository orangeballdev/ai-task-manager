import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { decideToolRequest, type ToolRequestDecision } from "@/lib/task-actions";
import {
  AGENT_PACKAGES_SETTING, packageId, packageViews, parseDesiredPackages, parseToolRequestState,
  type ToolRequestState,
} from "@/lib/agent-packages";
import { allComponents, componentView, parseDesiredComponents, PLUGIN_COMPONENTS_SETTING } from "@/lib/plugin-components";
import { listHeartbeats } from "@/lib/workload-settings";
import { liveHeartbeats } from "@/lib/capabilities";

/** One requested item's live install state, in `request.items` order. */
export interface ToolRequestItemProgress {
  status: "queued" | "installing" | "installed" | "failed";
  /** The worker's current step ("Downloading the model…"), or an error / waiting reason. */
  detail: string | null;
}

/** Per-item progress while the request is downloading — the same data as Files → Agent tools. */
async function itemProgress(request: ToolRequestState): Promise<ToolRequestItemProgress[]> {
  const [heartbeats, componentsRow, packagesRow] = await Promise.all([
    listHeartbeats(prisma),
    prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } }),
    prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } }),
  ]);
  const now = new Date();
  const desiredComponents = parseDesiredComponents(componentsRow?.value);
  const components = new Map(allComponents().map(({ component }) => [component.id, component]));
  const reported = liveHeartbeats(heartbeats, now).map((hb) => {
    try { return JSON.parse(hb.components ?? "{}") as Record<string, { state: string }>; } catch { return {}; }
  });
  const packages = new Map(packageViews(parseDesiredPackages(packagesRow?.value), reported).map((p) => [p.id, p]));
  const noWorker = reported.length === 0 ? "Waiting for a worker to start" : "Waiting for a worker";

  return request.items.map((item): ToolRequestItemProgress => {
    if (item.kind === "component") {
      const component = components.get(item.id);
      if (!component) return { status: "failed", detail: "Unknown download" };
      const view = componentView(component, desiredComponents, heartbeats, now);
      if (view.status === "installed" || view.status === "system") return { status: "installed", detail: null };
      if (view.status === "installing" || view.status === "failed") return { status: view.status, detail: view.detail };
      return { status: "queued", detail: view.detail ?? noWorker };
    }
    const view = packages.get(packageId(item.kind, item.name));
    if (!view) return { status: "queued", detail: noWorker };
    if (view.status === "installed" || view.status === "installing" || view.status === "failed") {
      return { status: view.status, detail: view.status === "installed" ? null : view.detail };
    }
    return { status: "queued", detail: view.detail ?? noWorker };
  });
}

/** The task's tool request (src/lib/agent-packages.ts), polled by the task page's card. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const task = await prisma.task.findUnique({ where: { id }, select: { status: true, toolRequest: true } });
  if (!task) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const request = parseToolRequestState(task.toolRequest);
  const progress = request && (request.status === "installing" || request.status === "failed") ? await itemProgress(request) : null;
  return NextResponse.json({ taskStatus: task.status, request, progress });
}

/**
 * Approve (download, then resume) or deny (resume without) what the agent asked to install.
 * Body: `{ decision: "approve" | "deny", note?: string }`. Approving a failed request retries it.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let body: { decision?: string; note?: string | null };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const result = await decideToolRequest(id, body.decision as ToolRequestDecision, body.note ?? null);
  if (!result.ok) {
    return NextResponse.json({ error: result.code === "not_found" ? "Not found" : result.message }, { status: result.status });
  }
  return NextResponse.json({ ok: true, ...result.value });
}
