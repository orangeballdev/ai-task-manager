// Downloadable plugin components (FFmpeg, speech-to-text, motion graphics, …): the pure half.
//
// There is one worker image. A plugin's heavier tools aren't baked into it; each plugin
// declares `components` (src/plugins/types.ts) and Settings → Plugins offers a Download
// button for each. The flow is desired-state, so any number of workers converge on it:
//
//   UI/API ── writes ──▶ `plugin_components` Setting  { componentId: { option?, requestedAt } }
//   worker ── reads it every poll, plans with planComponentActions(), installs/removes into
//             the tools dir (src/worker/components.ts), and reports per-component status on
//             its WorkerHeartbeat row (`components` JSON) ──▶ componentView() for the UI.
//
// What a worker can actually run is still decided by its probed capabilities, so tools a
// bare-metal host installed itself (apt/brew) count as present ("system").
import { WORKLOAD_PLUGINS } from "../plugins/registry";
import type { PluginComponent, WorkloadManifest } from "../plugins/types";
import { heartbeatCapabilities, liveHeartbeats, type HeartbeatLike } from "./capabilities";

export const PLUGIN_COMPONENTS_SETTING = "plugin_components";

/** One component the user asked for. `requestedAt` changes on every click, so "Retry" re-runs a failed install. */
export interface DesiredComponent {
  option?: string;
  requestedAt: string;
}

export type DesiredComponents = Record<string, DesiredComponent>;

/** What a worker reports for one component (absent = nothing of ours on disk). */
export type WorkerComponentStatus =
  | { state: "installed"; version?: string; option?: string; options?: string[]; sizeBytes?: number; installedAt: string }
  | { state: "installing"; step: string; requestedAt: string; startedAt: string }
  | { state: "removing" }
  | { state: "failed"; error: string; requestedAt: string }
  | { state: "unsupported"; reason: string };

export type WorkerComponentStatuses = Record<string, WorkerComponentStatus>;

export interface ComponentRef {
  pluginId: string;
  pluginLabel: string;
  component: PluginComponent;
}

export function allComponents(plugins: readonly WorkloadManifest[] = WORKLOAD_PLUGINS): ComponentRef[] {
  return plugins.flatMap((p) => (p.components ?? []).map((component) => ({ pluginId: p.id, pluginLabel: p.label, component })));
}

export function findComponent(id: string, plugins: readonly WorkloadManifest[] = WORKLOAD_PLUGINS): ComponentRef | null {
  return allComponents(plugins).find((c) => c.component.id === id) ?? null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseDesiredComponents(value: string | null | undefined): DesiredComponents {
  if (!value) return {};
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { return {}; }
  if (!isRecord(raw)) return {};
  const out: DesiredComponents = {};
  for (const [id, v] of Object.entries(raw)) {
    if (!isRecord(v) || typeof v.requestedAt !== "string") continue;
    out[id] = { requestedAt: v.requestedAt, ...(typeof v.option === "string" && { option: v.option }) };
  }
  return out;
}

export function parseWorkerComponentStatuses(value: string | null | undefined): WorkerComponentStatuses {
  if (!value) return {};
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { return {}; }
  if (!isRecord(raw)) return {};
  const out: WorkerComponentStatuses = {};
  const states = new Set(["installed", "installing", "removing", "failed", "unsupported"]);
  for (const [id, v] of Object.entries(raw)) {
    if (isRecord(v) && typeof v.state === "string" && states.has(v.state)) out[id] = v as WorkerComponentStatus;
  }
  return out;
}

export type ComponentRequest = { componentId: unknown; action: unknown; option?: unknown };

/**
 * Applies a Download/Remove click to the desired state. Validates the component and its
 * option; a download of an already-wanted component (e.g. "Retry", or another model) gets a
 * fresh `requestedAt`.
 */
export function applyComponentRequest(
  desired: DesiredComponents,
  req: ComponentRequest,
  now: Date,
  plugins: readonly WorkloadManifest[] = WORKLOAD_PLUGINS,
): { ok: true; desired: DesiredComponents } | { ok: false; error: string } {
  if (typeof req.componentId !== "string") return { ok: false, error: "'componentId' is required." };
  const ref = findComponent(req.componentId, plugins);
  if (!ref) return { ok: false, error: `Unknown component '${req.componentId}'.` };
  const next = { ...desired };
  if (req.action === "remove") {
    delete next[req.componentId];
    return { ok: true, desired: next };
  }
  if (req.action !== "install") return { ok: false, error: "'action' must be \"install\" or \"remove\"." };
  const opt = ref.component.option;
  let option: string | undefined;
  if (opt) {
    option = req.option === undefined || req.option === null || req.option === "" ? opt.default : String(req.option);
    if (!opt.choices.some((c) => c.value === option)) return { ok: false, error: `'${option}' isn't a ${opt.label.toLowerCase()} ${ref.component.label} offers.` };
  } else if (req.option !== undefined && req.option !== null && req.option !== "") {
    return { ok: false, error: `${ref.component.label} has no options.` };
  }
  next[req.componentId] = { requestedAt: now.toISOString(), ...(option && { option }) };
  return { ok: true, desired: next };
}

/** What this worker has of ours on disk, per component (read by the worker from the tools dir). */
export interface LocalInstall {
  option?: string;
  options?: string[];
}

export type ComponentAction =
  | { kind: "install"; componentId: string; option?: string; requestedAt: string }
  | { kind: "remove"; componentId: string };

/**
 * What a worker should do to match the desired state. An install that already failed for this
 * exact request isn't retried until the user asks again (new `requestedAt`); a component the
 * worker can't install on its platform is skipped.
 */
export function planComponentActions(
  desired: DesiredComponents,
  local: Record<string, LocalInstall | undefined>,
  statuses: WorkerComponentStatuses,
  plugins: readonly WorkloadManifest[] = WORKLOAD_PLUGINS,
): ComponentAction[] {
  const actions: ComponentAction[] = [];
  for (const { component } of allComponents(plugins)) {
    const want = desired[component.id];
    const have = local[component.id];
    const status = statuses[component.id];
    if (want) {
      if (status?.state === "unsupported") continue;
      if (status?.state === "failed" && status.requestedAt === want.requestedAt) continue;
      const optionMissing = !!component.option && !!want.option && have?.option !== want.option;
      if (!have || optionMissing) actions.push({ kind: "install", componentId: component.id, option: want.option, requestedAt: want.requestedAt });
    } else if (have) {
      actions.push({ kind: "remove", componentId: component.id });
    }
  }
  return actions;
}

export type ComponentViewStatus =
  /** Downloaded by us and detected on every live worker. */
  | "installed"
  /** Detected on every live worker, but installed outside the task manager (apt, brew, an older image). */
  | "system"
  | "installing"
  /** Asked for; a worker will start on it at its next poll. */
  | "queued"
  | "removing"
  | "failed"
  | "unsupported"
  | "not-installed";

export interface ComponentView {
  id: string;
  label: string;
  purpose: string;
  sizeNote: string;
  required: boolean;
  recommended: boolean;
  option: PluginComponent["option"] | null;
  wanted: boolean;
  desiredOption: string | null;
  status: ComponentViewStatus;
  /** Progress step, error or reason, for the status line. */
  detail: string | null;
  installedOption: string | null;
  installedOptions: string[];
  sizeBytes: number | null;
}

export interface HeartbeatWithComponents extends HeartbeatLike {
  components?: string | null;
}

/** One component's state across the live workers, for Settings → Plugins. */
export function componentView(
  component: PluginComponent,
  desired: DesiredComponents,
  heartbeats: HeartbeatWithComponents[],
  now: Date,
): ComponentView {
  const want = desired[component.id];
  const base: ComponentView = {
    id: component.id,
    label: component.label,
    purpose: component.purpose,
    sizeNote: component.sizeNote,
    required: component.required,
    recommended: component.recommended,
    option: component.option ?? null,
    wanted: !!want,
    desiredOption: want?.option ?? null,
    status: "not-installed",
    detail: null,
    installedOption: null,
    installedOptions: [],
    sizeBytes: null,
  };
  const live = liveHeartbeats(heartbeats, now);
  if (live.length === 0) {
    return { ...base, status: want ? "queued" : "not-installed", detail: want ? "Waiting for a worker to start" : null };
  }
  const statuses = live.map((hb) => parseWorkerComponentStatuses(hb.components)[component.id]);
  const installing = statuses.find((s) => s?.state === "installing");
  if (installing?.state === "installing") return { ...base, status: "installing", detail: installing.step };
  if (statuses.some((s) => s?.state === "removing")) return { ...base, status: "removing" };

  const installed = statuses.find((s) => s?.state === "installed");
  const withInstall = installed?.state === "installed"
    ? {
        installedOption: installed.option ?? null,
        installedOptions: installed.options ?? (installed.option ? [installed.option] : []),
        sizeBytes: installed.sizeBytes ?? null,
      }
    : {};
  const everyoneHasIt = live.every((hb) => {
    const caps = new Set(heartbeatCapabilities(hb));
    return component.provides.every((c) => caps.has(c));
  });

  if (!want && installed) return { ...base, ...withInstall, status: "removing" };
  if (want) {
    const failed = statuses.find((s) => s?.state === "failed" && s.requestedAt === want.requestedAt);
    if (failed?.state === "failed") return { ...base, ...withInstall, status: "failed", detail: failed.error };
  }
  if (everyoneHasIt) {
    const optionPending = !!want?.option && !!installed && installed.state === "installed" && installed.option !== want.option;
    if (optionPending) return { ...base, ...withInstall, status: "queued", detail: `Switching to ${want!.option}` };
    if (installed) return { ...base, ...withInstall, status: "installed", detail: installed.state === "installed" ? installed.version ?? null : null };
    return { ...base, status: "system", detail: "Already installed on the worker" };
  }
  const unsupported = statuses.filter((s) => s?.state === "unsupported");
  if (unsupported.length === live.length && unsupported[0]?.state === "unsupported") {
    return { ...base, status: "unsupported", detail: unsupported[0].reason };
  }
  if (want) return { ...base, ...withInstall, status: "queued", detail: "Waiting for a worker" };
  return base;
}

/** Every component of a plugin, viewed. */
export function pluginComponentViews(
  plugin: WorkloadManifest,
  desired: DesiredComponents,
  heartbeats: HeartbeatWithComponents[],
  now: Date,
): ComponentView[] {
  return (plugin.components ?? []).map((c) => componentView(c, desired, heartbeats, now));
}

/**
 * The "## Installed tools" system-prompt section for a task of `plugin`, from *this* worker's
 * capabilities: what's there and how to use it, and what isn't, with the instruction to tell
 * the user which download they need instead of installing it. `details` adds per-component
 * lines (e.g. the downloaded Whisper models). Empty for plugins without components.
 */
export function buildInstalledToolsPrompt(
  plugin: WorkloadManifest,
  capabilities: Iterable<string>,
  details: Record<string, string | undefined> = {},
): string {
  const components = plugin.components ?? [];
  if (components.length === 0) return "";
  const have = new Set(capabilities);
  const installed = components.filter((c) => c.provides.every((p) => have.has(p)));
  const missing = components.filter((c) => !installed.includes(c));
  const lines = ["## Installed tools", ""];
  if (installed.length > 0) {
    for (const c of installed) {
      lines.push(`- **${c.label}** — ${c.agentUsage}`);
      if (details[c.id]) lines.push(`  ${details[c.id]}`);
    }
  } else {
    lines.push("- None of this workload's optional tools are installed.");
  }
  if (missing.length > 0) {
    lines.push(
      "",
      "Not installed on this worker:",
      ...missing.map((c) => `- **${c.label}** (\`${c.id}\`) — ${c.purpose}`),
      "",
      "Don't install these yourself (no pip, npm, apt or downloads of them) and don't work around a missing one. If the task needs one, request it by its id as described under \"Requesting tools\": the task pauses until the user approves the download, then resumes here with it installed.",
    );
  }
  return lines.join("\n");
}
