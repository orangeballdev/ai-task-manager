import { EFFORT_LABELS, isTaskEffort, normalizeEffortChoice, SMART_CHOICE } from "@/lib/effort";

/**
 * Run settings that can be changed alongside a follow-up message (the cog in the task
 * page's chat box, and the provider/model/effort args of the MCP `send_task_message`
 * tool). Each key is optional: only the keys present are changed on the task, and the
 * follow-up run (and any after it) uses the new values — the same columns the task's
 * Advanced Options write.
 *
 * - `aiProviderId`: a provider connection id, or null for the default provider.
 * - `useSmartProvider`: true = the Smart Provider Picker (clears any pinned connection).
 * - `model`: a model id, "smart", or null for the provider's default.
 * - `effort`: an effort level, "smart", or null for the provider's default.
 */
export interface FollowUpSettings {
  aiProviderId?: string | null;
  useSmartProvider?: boolean;
  model?: string | null;
  effort?: string | null;
}

/** The task columns a follow-up's settings write. */
export interface FollowUpSettingsData {
  aiProviderId?: string | null;
  useSmartProvider?: boolean;
  model?: string | null;
  effort?: string | null;
}

/**
 * Reads untrusted request input into FollowUpSettings: unknown keys and wrong types are
 * dropped, blanks become null ("default"). Returns null when nothing is left to change.
 */
export function parseFollowUpSettings(raw: unknown): FollowUpSettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const out: FollowUpSettings = {};
  if ("aiProviderId" in input && (input.aiProviderId === null || typeof input.aiProviderId === "string")) {
    out.aiProviderId = (input.aiProviderId as string | null)?.trim() || null;
  }
  if (typeof input.useSmartProvider === "boolean") out.useSmartProvider = input.useSmartProvider;
  if ("model" in input && (input.model === null || typeof input.model === "string")) {
    out.model = (input.model as string | null)?.trim() || null;
  }
  if ("effort" in input && (input.effort === null || typeof input.effort === "string")) {
    out.effort = input.effort;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The task update for these settings, or an error message for an effort that isn't a
 * level. Mirrors PATCH /api/tasks/[id]: choosing Smart Provider clears the pinned connection.
 */
export function followUpSettingsData(settings: FollowUpSettings): { ok: true; data: FollowUpSettingsData } | { ok: false; error: string } {
  const data: FollowUpSettingsData = {};
  if (settings.effort !== undefined) {
    const effort = settings.effort === null || settings.effort === "" ? null : normalizeEffortChoice(settings.effort);
    if (settings.effort && !effort) {
      return { ok: false, error: `Unknown effort '${settings.effort}'. Use one of: ${Object.keys(EFFORT_LABELS).join(", ")}, ${SMART_CHOICE}, or leave it empty for the provider default.` };
    }
    data.effort = effort;
  }
  if (settings.model !== undefined) data.model = settings.model?.trim() || null;
  if (settings.useSmartProvider !== undefined) data.useSmartProvider = settings.useSmartProvider;
  if (settings.useSmartProvider) {
    data.aiProviderId = null;
  } else if (settings.aiProviderId !== undefined) {
    data.aiProviderId = settings.aiProviderId || null;
    // Pinning a connection (or going back to the default) turns Smart Provider off.
    if (settings.useSmartProvider === undefined) data.useSmartProvider = false;
  }
  return { ok: true, data };
}

/** Keeps only the settings that differ from the task's current values. */
export function changedFollowUpSettings(
  current: FollowUpSettingsData,
  next: FollowUpSettingsData,
): FollowUpSettingsData {
  const out: FollowUpSettingsData = {};
  if (next.effort !== undefined && (next.effort ?? null) !== (current.effort ?? null)) out.effort = next.effort;
  if (next.model !== undefined && (next.model ?? null) !== (current.model ?? null)) out.model = next.model;
  const providerChanged =
    (next.aiProviderId !== undefined && (next.aiProviderId ?? null) !== (current.aiProviderId ?? null)) ||
    (next.useSmartProvider !== undefined && next.useSmartProvider !== !!current.useSmartProvider);
  if (providerChanged) {
    if (next.aiProviderId !== undefined) out.aiProviderId = next.aiProviderId;
    if (next.useSmartProvider !== undefined) out.useSmartProvider = next.useSmartProvider;
  }
  return out;
}

/**
 * One log line naming what the follow-up changed, e.g.
 * "Settings for this follow-up: provider → Claude CLI, model → claude-opus-5-5, effort → High."
 * `providerName` names the pinned connection (when one is pinned). Null when nothing changed.
 */
export function describeFollowUpSettings(changed: FollowUpSettingsData, providerName?: string | null): string | null {
  const parts: string[] = [];
  if (changed.useSmartProvider) parts.push("provider → Smart Provider");
  else if (changed.aiProviderId !== undefined || changed.useSmartProvider === false) {
    parts.push(`provider → ${changed.aiProviderId ? providerName || changed.aiProviderId : "default"}`);
  }
  if (changed.model !== undefined) {
    parts.push(`model → ${changed.model === SMART_CHOICE ? "smart" : changed.model ?? "provider default"}`);
  }
  if (changed.effort !== undefined) {
    const effort = changed.effort;
    parts.push(`effort → ${effort === SMART_CHOICE ? "smart" : isTaskEffort(effort) ? EFFORT_LABELS[effort] : "provider default"}`);
  }
  return parts.length > 0 ? `Settings for this follow-up: ${parts.join(", ")}.` : null;
}
