// Approving an agent's tool request (src/lib/agent-packages.ts), shared by the user's
// decision (decideToolRequest() in task-actions.ts — UI, MCP) and the worker's auto-approve
// (collectToolRequest() in src/worker/tool-requests.ts, when Settings → Agent Tools → "Approve
// agent tool requests automatically" is on). Takes the Prisma client as an argument so the
// worker can pass its own.
import {
  AGENT_PACKAGES_SETTING,
  addApprovedPackages,
  parseDesiredPackages,
  type ToolRequestState,
} from "./agent-packages";
import { PLUGIN_COMPONENTS_SETTING, applyComponentRequest, parseDesiredComponents } from "./plugin-components";
import { AWAITING_APPROVAL_STATUS } from "./team-progress";

/** Setting: "true" = the worker approves every tool request itself; anything else = ask. */
export const TOOL_REQUEST_AUTO_APPROVE_SETTING = "agent_tool_requests_auto_approve";

export function parseAutoApprove(value: string | null | undefined): boolean {
  return value === "true";
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

export type ApproveResult = { ok: true } | { ok: false; reason: "invalid_component" | "not_waiting"; message: string };

/**
 * Queues every item for download — components exactly as if clicked in Settings → Plugins,
 * packages/files in the `agent_packages` Setting — and marks the request `installing`. The
 * task stays in awaiting_approval; the worker re-queues it once everything is installed.
 */
export async function approveToolRequest(
  prisma: PrismaLike,
  taskId: string,
  state: ToolRequestState,
  note: string | undefined,
  now: Date,
): Promise<ApproveResult> {
  let components = parseDesiredComponents((await prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } }))?.value);
  for (const item of state.items) {
    if (item.kind !== "component") continue;
    const r = applyComponentRequest(components, { componentId: item.id, action: "install", option: components[item.id]?.option }, now);
    if (!r.ok) return { ok: false, reason: "invalid_component", message: r.error };
    components = r.desired;
  }
  const packages = addApprovedPackages(
    parseDesiredPackages((await prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } }))?.value),
    state.items, taskId, now,
  );
  const next: ToolRequestState = { ...state, status: "installing", decidedAt: now.toISOString(), note, error: undefined };
  const updated = await prisma.task.updateMany({ where: { id: taskId, status: AWAITING_APPROVAL_STATUS }, data: { toolRequest: JSON.stringify(next) } });
  if (updated.count === 0) return { ok: false, reason: "not_waiting", message: "Task is no longer waiting for approval." };
  const componentsValue = JSON.stringify(components);
  const packagesValue = JSON.stringify(packages);
  await prisma.setting.upsert({ where: { key: PLUGIN_COMPONENTS_SETTING }, create: { key: PLUGIN_COMPONENTS_SETTING, value: componentsValue }, update: { value: componentsValue } });
  await prisma.setting.upsert({ where: { key: AGENT_PACKAGES_SETTING }, create: { key: AGENT_PACKAGES_SETTING, value: packagesValue }, update: { value: packagesValue } });
  return { ok: true };
}
