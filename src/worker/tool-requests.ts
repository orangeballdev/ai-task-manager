// Worker half of agent tool requests (pure half and the whole flow: src/lib/agent-packages.ts).
//
//  - toolRequestPromptSections(): what goes in every run's system prompt — how to ask, what's
//    already installed from earlier approvals, and (once) the outcome of this task's request.
//  - collectToolRequest(): after a run, turns `.tool-requests.json` into Task.toolRequest and
//    parks the task in awaiting_approval.
//  - advanceToolRequests(): every poll, re-queues tasks whose approved downloads are all
//    installed here — or, when a download failed, re-queues them with the error so the agent
//    can fix a typo, ask for an alternative or carry on without (no user click needed).
import fs from "fs";
import path from "path";
import {
  AGENT_PACKAGES_SETTING,
  MAX_TOOL_REQUEST_FAILURES,
  TOOL_REQUESTS_FILE,
  TOOL_REQUESTS_PROCESSED_FILE,
  buildAgentPackagesPrompt,
  buildToolRequestPromptSection,
  buildToolRequestResumeSection,
  carriedFailedAttempts,
  describeItem,
  packageId,
  parseDesiredPackages,
  parseToolRequestState,
  parseToolRequests,
  toolRequestProgress,
  type ItemProgress,
  type ToolRequestItem,
  type ToolRequestState,
} from "../lib/agent-packages";
import { allComponents, parseDesiredComponents, PLUGIN_COMPONENTS_SETTING } from "../lib/plugin-components";
import { AWAITING_APPROVAL_STATUS } from "../lib/team-progress";
import { approveToolRequest, parseAutoApprove, TOOL_REQUEST_AUTO_APPROVE_SETTING } from "../lib/tool-request-approval";
import { COMPONENT_INSTALLERS } from "../plugins/runtime";
import { agentFilesDir, installedPackagesForPrompt, packageFailure, readPackageRecords } from "./agent-packages";
import { currentComponentStatuses, readInstalled } from "./components";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;
type Log = (message: string, level?: "info" | "system" | "error") => Promise<void>;

/**
 * Prompt sections for a run. Marks the request's outcome as told (`resumedAt`), so a later
 * re-run of the same task doesn't hear about it again.
 */
export async function toolRequestPromptSections(
  prisma: PrismaLike,
  task: { id: string; toolRequest?: string | null },
  workspacePath: string,
  capabilities: Iterable<string>,
): Promise<string[]> {
  const have = new Set(capabilities);
  const available = allComponents()
    .map((c) => c.component)
    .filter((c) => !c.provides.every((p) => have.has(p)));
  const sections = [
    buildAgentPackagesPrompt(installedPackagesForPrompt(), agentFilesDir()),
    buildToolRequestPromptSection(workspacePath, available),
  ];
  const state = parseToolRequestState(task.toolRequest);
  if (state && !state.resumedAt && (state.status === "installed" || state.status === "denied" || state.status === "failed")) {
    sections.push(buildToolRequestResumeSection(state, agentFilesDir()));
    const told: ToolRequestState = { ...state, resumedAt: new Date().toISOString() };
    await prisma.task.update({ where: { id: task.id }, data: { toolRequest: JSON.stringify(told) } });
  }
  return sections.filter(Boolean);
}

/**
 * After a run: if the agent asked for tools, park the task for approval. Returns true when it
 * did (the caller then stops: nothing is committed or saved until the task resumes).
 */
export async function collectToolRequest(prisma: PrismaLike, taskId: string, workspacePath: string, log: Log): Promise<boolean> {
  const file = path.join(workspacePath, TOOL_REQUESTS_FILE);
  if (!fs.existsSync(file)) return false;
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } finally {
    // Renamed either way, so a retry doesn't ask again for the same things.
    try { fs.renameSync(file, path.join(workspacePath, TOOL_REQUESTS_PROCESSED_FILE)); } catch { /* best effort */ }
  }
  const { items, errors } = parseToolRequests(raw, allComponents().map((c) => c.component));
  for (const e of errors) await log(`Tool request: ${e}`, "error");
  if (items.length === 0) {
    await log(`Tool request: ${TOOL_REQUESTS_FILE} had nothing usable, so the task carries on as if nothing was asked.`, "system");
    return false;
  }
  // A request made right after a failed one is the agent retrying: keep counting, so
  // buildToolRequestResumeSection() can tell it to stop after MAX_TOOL_REQUEST_FAILURES.
  const previous = parseToolRequestState((await prisma.task.findUnique({ where: { id: taskId }, select: { toolRequest: true } }))?.toolRequest);
  const failedAttempts = carriedFailedAttempts(previous);
  const state: ToolRequestState = {
    items,
    status: "pending",
    requestedAt: new Date().toISOString(),
    ...(failedAttempts > 0 && { failedAttempts }),
  };
  await prisma.task.update({
    where: { id: taskId },
    data: { status: AWAITING_APPROVAL_STATUS, nextRetryAt: null, toolRequest: JSON.stringify(state) },
  });
  const list = items.map((i) => `- ${describeItem(i)}${i.reason ? ` — ${i.reason}` : ""}`).join("\n");
  // Settings → Agent Tools → "Approve agent tool requests automatically": approve straight away,
  // exactly as the Approve button would. The task still waits (awaiting_approval) for the
  // download, and advanceToolRequests() re-queues it once everything is installed.
  const autoApprove = parseAutoApprove((await prisma.setting.findUnique({ where: { key: TOOL_REQUEST_AUTO_APPROVE_SETTING } }))?.value);
  if (autoApprove) {
    const approved = await approveToolRequest(prisma, taskId, state, undefined, new Date());
    if (approved.ok) {
      await log(`The agent asked to install:\n${list}\n\nApproved automatically (Settings → Plugins) — downloading now; the task carries on once everything is installed.`, "system");
      return true;
    }
    await log(`Couldn't approve the tool request automatically: ${approved.message}`, "error");
  }
  await log(`The agent is asking to install:\n${list}\n\nThe task is waiting for your approval.`, "system");
  return true;
}

function componentProgress(item: Extract<ToolRequestItem, { kind: "component" }>, capabilities: Set<string>, desiredAt: string | undefined): ItemProgress {
  const ref = allComponents().find((c) => c.component.id === item.id);
  if (!ref) return { state: "failed", error: "it's no longer offered" };
  if (readInstalled(item.id) || ref.component.provides.every((p) => capabilities.has(p))) return { state: "installed" };
  const status = currentComponentStatuses()[item.id];
  if (status?.state === "failed" && status.requestedAt === desiredAt) return { state: "failed", error: status.error };
  const unsupported = COMPONENT_INSTALLERS[item.id]?.unsupportedReason?.(process.platform, process.arch);
  if (unsupported) return { state: "failed", error: unsupported };
  return { state: "waiting" };
}

/**
 * A failed request goes straight back to the agent (re-queued, `retryCount` bumped, same
 * workspace): its resume section carries the error and asks it to check for a typo, ask for
 * an alternative, or carry on without. Failed pip/npm/file entries are dropped from the
 * desired packages, so they don't linger in Files → Agent tools and a corrected request with
 * the same name is a fresh download. (Failed plugin downloads stay, with their Retry button
 * in Settings → Plugins.) `failedAttempts` is the count *before* this failure.
 */
async function handBackFailedRequest(prisma: PrismaLike, taskId: string, state: ToolRequestState, error: string, failedItems: number[]): Promise<void> {
  const failedAttempts = (state.failedAttempts ?? 0) + 1;
  const next: ToolRequestState = { ...state, status: "failed", error, failedItems, failedAttempts, resumedAt: undefined };
  const updated = await prisma.task.updateMany({
    where: { id: taskId, status: AWAITING_APPROVAL_STATUS },
    data: { status: "pending", isEnabled: true, nextRetryAt: null, retryCount: { increment: 1 }, toolRequest: JSON.stringify(next) },
  });
  if (updated.count === 0) return;

  const failedIds = new Set(
    failedItems
      .map((i) => state.items[i])
      .filter((item): item is Exclude<ToolRequestItem, { kind: "component" }> => !!item && item.kind !== "component")
      .map((item) => packageId(item.kind, item.name)),
  );
  if (failedIds.size > 0) {
    const row = await prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } });
    const desired = parseDesiredPackages(row?.value);
    let changed = false;
    for (const id of failedIds) {
      // Only drop it while it's still this task's entry (no later approval re-asked for it).
      if (desired[id]?.taskId === taskId && desired[id]?.requestedAt === state.decidedAt) {
        delete desired[id];
        changed = true;
      }
    }
    if (changed) await prisma.setting.update({ where: { key: AGENT_PACKAGES_SETTING }, data: { value: JSON.stringify(desired) } });
  }

  const outcome = failedAttempts >= MAX_TOOL_REQUEST_FAILURES
    ? `That's ${failedAttempts} failed requests in a row, so the agent will finish without them.`
    : "Handed back to the agent to check its request for a mistake, ask for an alternative, or carry on without it.";
  await prisma.taskLog.create({ data: { taskId, content: `Couldn't install what the agent asked for — ${error}. ${outcome}`, level: "system" } });
}

/**
 * Re-queues tasks whose approved request is now fully installed on this worker (with
 * `retryCount` bumped so the workspace is reused), and hands a failed request back to the
 * agent once nothing is still downloading. Probed capabilities must be current, so call it
 * after a re-probe.
 */
export async function advanceToolRequests(prisma: PrismaLike, capabilities: Iterable<string>): Promise<void> {
  const tasks: { id: string; toolRequest: string | null }[] = await prisma.task.findMany({
    where: {
      status: AWAITING_APPROVAL_STATUS,
      // "failed": requests that failed before failures were handed back automatically, still
      // parked waiting for a click — hand them back too.
      OR: [{ toolRequest: { contains: "\"installing\"" } }, { toolRequest: { contains: "\"failed\"" } }],
    },
    select: { id: true, toolRequest: true },
  });
  if (tasks.length === 0) return;
  const caps = new Set(capabilities);
  const desiredComponents = parseDesiredComponents((await prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } }))?.value);
  const records = readPackageRecords();
  for (const t of tasks) {
    const state = parseToolRequestState(t.toolRequest);
    if (!state) continue;
    if (state.status === "failed") {
      const before = Math.max(0, (state.failedAttempts ?? 1) - 1);
      await handBackFailedRequest(prisma, t.id, { ...state, failedAttempts: before }, state.error ?? "a download failed", state.failedItems ?? state.items.map((_, i) => i));
      continue;
    }
    if (state.status !== "installing") continue;
    const progress = toolRequestProgress(state.items, (item) => {
      if (item.kind === "component") return componentProgress(item, caps, desiredComponents[item.id]?.requestedAt);
      const id = packageId(item.kind, item.name);
      if (records[id]?.spec === item.spec) return { state: "installed" };
      const failed = packageFailure(id);
      return failed ? { state: "failed", error: failed } : { state: "waiting" };
    });
    if (progress.state === "waiting") continue;
    if (progress.state === "failed") {
      await handBackFailedRequest(prisma, t.id, state, progress.error, progress.failedItems);
      continue;
    }
    const next: ToolRequestState = { ...state, status: "installed" };
    const updated = await prisma.task.updateMany({
      where: { id: t.id, status: AWAITING_APPROVAL_STATUS },
      data: { status: "pending", isEnabled: true, nextRetryAt: null, retryCount: { increment: 1 }, toolRequest: JSON.stringify(next) },
    });
    if (updated.count > 0) {
      await prisma.taskLog.create({ data: { taskId: t.id, content: "Everything the agent asked for is installed — the task is queued to carry on.", level: "system" } });
    }
  }
}
