// The one list of workload plugins. Adding a workload = a new folder under src/plugins/
// plus an entry here (and, if it has a form section or worker hooks, in forms.tsx /
// runtime.ts). Pure: safe to import from the app, the worker, MCP and tests.
import type { CapabilityProbe, WorkloadManifest } from "./types";
import { codingManifest } from "./coding/manifest";
import { generalManifest } from "./general/manifest";
import { designManifest } from "./design/manifest";
import { videoManifest } from "./video/manifest";

export type { WorkloadManifest } from "./types";

/** Order = order of the workload picker cards. */
export const WORKLOAD_PLUGINS: readonly WorkloadManifest[] = [codingManifest, generalManifest, designManifest, videoManifest];

export const DEFAULT_WORKLOAD = "coding";

/** The Setting row holding the enabled map (JSON id → boolean). */
export const WORKLOAD_PLUGINS_SETTING = "workload_plugins";
/** The Setting row recording which starter teams were already seeded (JSON array of keys). */
export const WORKLOAD_SEEDED_TEAMS_SETTING = "workload_seeded_teams";
/**
 * The Setting row remembering, per seeded starter team, its team id and a hash of the
 * instructions we last shipped for each member — so an app update can refresh members the
 * user hasn't edited without overwriting ones they have (see syncStarterTeams()).
 */
export const WORKLOAD_STARTER_TEAM_STATE_SETTING = "workload_starter_team_state";
/**
 * Env var the installer writes (`.env`) / Helm's `plugins` value: initial value of the enabled
 * map when the Setting is missing. (Plugins' tools are downloaded from Settings → Plugins; this
 * no longer picks a worker image.)
 */
export const ENABLE_PLUGINS_ENV = "AI_TASK_MANAGER_PLUGINS";

export function getWorkloadPlugin(id: string | null | undefined): WorkloadManifest | undefined {
  return WORKLOAD_PLUGINS.find((p) => p.id === id);
}

/** The manifest for a stored workload id, falling back to coding for unknown ids (e.g. a removed plugin). */
export function workloadPluginOrDefault(id: string | null | undefined): WorkloadManifest {
  return getWorkloadPlugin(id) ?? getWorkloadPlugin(DEFAULT_WORKLOAD)!;
}

export function isKnownWorkload(id: unknown): id is string {
  return typeof id === "string" && WORKLOAD_PLUGINS.some((p) => p.id === id);
}

/**
 * Which plugins are enabled, from the `workload_plugins` Setting value (JSON map id →
 * boolean). Missing ids get the plugin's `defaultEnabled`; core plugins are always on
 * whatever the map says; malformed JSON is treated as an empty map.
 *
 * `envValue` is the installer's `AI_TASK_MANAGER_PLUGINS` (comma-separated ids,
 * `none` for no optional ones). It only applies while the Setting is missing (`null`),
 * i.e. as the *initial* value — once the user saves Settings → Plugins, the Setting wins.
 */
export function resolveEnabledPlugins(
  settingValue: string | null | undefined,
  envValue?: string | null,
  plugins: readonly WorkloadManifest[] = WORKLOAD_PLUGINS,
): Record<string, boolean> {
  let map: Record<string, unknown> = {};
  if (settingValue === null || settingValue === undefined) {
    map = parseEnablePluginsEnv(envValue, plugins);
  } else {
    try {
      const parsed = JSON.parse(settingValue);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) map = parsed;
    } catch { /* malformed → defaults */ }
  }
  const out: Record<string, boolean> = {};
  for (const p of plugins) {
    out[p.id] = p.core ? true : typeof map[p.id] === "boolean" ? (map[p.id] as boolean) : p.defaultEnabled;
  }
  return out;
}

/**
 * `AI_TASK_MANAGER_PLUGINS=video,design` → { video: true, design: true, <other optional>: false }.
 * `none` → every optional plugin off. Empty/unset → {} (defaults apply).
 */
export function parseEnablePluginsEnv(
  envValue: string | null | undefined,
  plugins: readonly WorkloadManifest[] = WORKLOAD_PLUGINS,
): Record<string, boolean> {
  const raw = (envValue ?? "").trim().toLowerCase();
  if (!raw) return {};
  const ids = raw === "none" ? [] : raw.split(",").map((s) => s.trim()).filter(Boolean);
  const out: Record<string, boolean> = {};
  for (const p of plugins) {
    if (p.core) continue;
    // Listed → on. Not listed → off, except plugins on by default that need nothing extra
    // (design): the installer only asks about plugins with extra requirements.
    out[p.id] = ids.includes(p.id) || (raw !== "none" && p.defaultEnabled && p.requires.length === 0);
  }
  return out;
}

/** Enabled plugins, in registry order. */
export function enabledWorkloads(enabled: Record<string, boolean>): WorkloadManifest[] {
  return WORKLOAD_PLUGINS.filter((p) => enabled[p.id]);
}

/** Every probe declared by any plugin, de-duplicated by capability id. */
export function allCapabilityProbes(plugins: readonly WorkloadManifest[] = WORKLOAD_PLUGINS): CapabilityProbe[] {
  const seen = new Map<string, CapabilityProbe>();
  for (const p of plugins) for (const probe of p.probes ?? []) if (!seen.has(probe.id)) seen.set(probe.id, probe);
  return [...seen.values()];
}

/**
 * Whether the new-task form should show the workload picker at all: not when only the core
 * plugins (coding + general) are on — then it defaults to coding and the output-type cards
 * cover "general" work just like before.
 */
export function shouldShowWorkloadPicker(enabled: Record<string, boolean>): boolean {
  return enabledWorkloads(enabled).some((p) => !p.core);
}

/** The message every create path returns for a disabled workload. */
export function workloadDisabledMessage(id: string): string {
  const label = getWorkloadPlugin(id)?.label.toLowerCase() ?? id;
  return `The ${label} workload is disabled. Enable it in Settings → Plugins.`;
}
