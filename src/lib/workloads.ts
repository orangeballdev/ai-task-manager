// Workload validation shared by every create/update path (POST /api/tasks, PATCH
// /api/tasks/[id], POST /api/v1/tasks, MCP create_task/update_task, webhooks, inbound
// email, Slack, recurring templates, subtasks). Pure — the enabled map and storage
// connections are passed in by the caller (see src/lib/workload-settings.ts for the DB half).
import {
  DEFAULT_WORKLOAD,
  getWorkloadPlugin,
  workloadDisabledMessage,
  WORKLOAD_PLUGINS,
} from "../plugins/registry";
import type { WorkloadField, WorkloadManifest, WorkloadOptions } from "../plugins/types";
import { isFileBasedOutput } from "./output-type";
import { isLocalInput, parseStorageSpec, type StorageInputSpec, type StorageOutputSpec } from "./storage";

/**
 * The workload a task without one belongs to. Used by the migration backfill (same
 * mapping, in SQL) and by every create path when the caller omits `workload`, so
 * existing API clients keep today's behaviour: design output → design; file/result
 * output with no repos → general; everything else → coding.
 */
export function inferWorkload(input: { outputType?: string | null; hasRepos: boolean }): string {
  if (input.outputType === "design") return "design";
  if (input.outputType === "video") return "video";
  if ((input.outputType === "file" || input.outputType === "result") && !input.hasRepos) return "general";
  return DEFAULT_WORKLOAD;
}

export type OptionsParse = { ok: true; options: WorkloadOptions } | { ok: false; field: string; message: string };

/**
 * Validates plugin-specific fields against the manifest's schema. Unknown keys are dropped
 * (so a form switching workloads can't smuggle another plugin's fields in), missing ones
 * get their default. `raw` may be an object or a JSON string; null/undefined = all defaults.
 */
export function validateWorkloadOptions(fields: WorkloadField[], raw: unknown): OptionsParse {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string" && raw.trim()) {
    try { raw = JSON.parse(raw); } catch { return { ok: false, field: "workloadOptions", message: "'workloadOptions' must be a JSON object." }; }
  }
  if (raw !== null && raw !== undefined && raw !== "") {
    if (typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, field: "workloadOptions", message: "'workloadOptions' must be an object." };
    }
    obj = raw as Record<string, unknown>;
  }
  const out: WorkloadOptions = {};
  for (const f of fields) {
    const name = `workloadOptions.${f.key}`;
    const v = obj[f.key];
    const missing = v === undefined || v === null || v === "";
    switch (f.type) {
      case "select": {
        if (missing) { if (f.default !== undefined) out[f.key] = f.default; break; }
        if (typeof v !== "string" || !f.options.some((o) => o.value === v)) {
          return { ok: false, field: name, message: `'${name}' must be one of: ${f.options.map((o) => o.value).join(", ")}.` };
        }
        out[f.key] = v;
        break;
      }
      case "multiselect": {
        const list = missing ? (f.default ?? []) : v;
        if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) {
          return { ok: false, field: name, message: `'${name}' must be an array of strings.` };
        }
        const bad = list.find((x) => !f.options.some((o) => o.value === x));
        if (bad) return { ok: false, field: name, message: `'${name}' has an unknown value '${bad}' (allowed: ${f.options.map((o) => o.value).join(", ")}).` };
        const unique = [...new Set(list as string[])];
        if (f.required && unique.length === 0) return { ok: false, field: name, message: `Pick at least one value for '${name}'.` };
        out[f.key] = unique;
        break;
      }
      case "number": {
        if (missing) { if (f.default !== undefined) out[f.key] = f.default; break; }
        const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
        if (!Number.isInteger(n) || n < f.min || n > f.max) {
          return { ok: false, field: name, message: `'${name}' must be a whole number from ${f.min} to ${f.max}.` };
        }
        out[f.key] = n;
        break;
      }
      case "text":
      case "textarea": {
        if (missing) break;
        if (typeof v !== "string") return { ok: false, field: name, message: `'${name}' must be a string.` };
        if (f.maxLength && v.length > f.maxLength) return { ok: false, field: name, message: `'${name}' is longer than ${f.maxLength} characters.` };
        if (v.trim()) out[f.key] = v;
        break;
      }
    }
  }
  return { ok: true, options: out };
}

/** Parses stored `Task.workloadOptions` leniently (for the prompt and the UI); bad JSON → {}. */
export function parseStoredWorkloadOptions(raw: string | null | undefined): WorkloadOptions {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as WorkloadOptions) : {};
  } catch {
    return {};
  }
}

export interface WorkloadTaskInput {
  /** Omitted → inferred from outputType/repos (inferWorkload). */
  workload?: unknown;
  /** Omitted → the workload's default output type. */
  outputType?: unknown;
  repoCount: number;
  workloadOptions?: unknown;
  storageInputs?: unknown;
  storageOutput?: unknown;
  /** Team the task runs with, plus that team's workload tag (null = untagged). */
  team?: { id: string; workload: string | null } | null;
  /** Review-only tickets skip most of this. */
  reviewOnly?: boolean;
}

export interface WorkloadTaskContext {
  /** From resolveEnabledPlugins(). */
  enabled: Record<string, boolean>;
  /** Ids of existing storage connections, with whether they're enabled/writable. */
  storageConnections: { id: string; isEnabled: boolean; writable: boolean }[];
  /**
   * True on an update of an existing task whose workload didn't change: a disabled
   * plugin doesn't block editing tasks that already exist (only creating new ones).
   */
  existingWorkload?: string | null;
}

export interface ValidatedWorkloadTask {
  workload: string;
  outputType: string;
  /** JSON or null — ready for the Task columns. */
  workloadOptions: string | null;
  storageInputs: string | null;
  storageOutput: string | null;
  storage: { inputs: StorageInputSpec[]; output: StorageOutputSpec };
}

export type WorkloadValidation =
  | { ok: true; value: ValidatedWorkloadTask }
  | { ok: false; field: string; message: string };

function bad(field: string, message: string): WorkloadValidation {
  return { ok: false, field, message };
}

/**
 * Checks a task's workload against everything that depends on it and returns the
 * normalised column values. Errors name the offending field (`workload`, `outputType`,
 * `repos`, `workloadOptions.<key>`, `storageInputs[0].connectionId`, `teamId`, …).
 */
export function validateWorkloadTask(input: WorkloadTaskInput, ctx: WorkloadTaskContext): WorkloadValidation {
  const outputTypeGiven = typeof input.outputType === "string" && input.outputType !== "";
  let workloadId: string;
  if (input.workload === undefined || input.workload === null || input.workload === "") {
    workloadId = inferWorkload({ outputType: outputTypeGiven ? (input.outputType as string) : null, hasRepos: input.repoCount > 0 });
  } else if (typeof input.workload !== "string") {
    return bad("workload", "'workload' must be a string.");
  } else {
    workloadId = input.workload;
  }
  const plugin: WorkloadManifest | undefined = getWorkloadPlugin(workloadId);
  if (!plugin) {
    return bad("workload", `Unknown workload '${workloadId}'. Known workloads: ${WORKLOAD_PLUGINS.map((p) => p.id).join(", ")}.`);
  }
  if (!ctx.enabled[plugin.id] && ctx.existingWorkload !== plugin.id) {
    return bad("workload", workloadDisabledMessage(plugin.id));
  }

  const outputType = outputTypeGiven ? (input.outputType as string) : plugin.defaultOutputType;
  if (!(plugin.outputTypes as string[]).includes(outputType)) {
    return bad("outputType", `The ${plugin.label.toLowerCase()} workload can't produce '${outputType}' output (allowed: ${plugin.outputTypes.join(", ")}).`);
  }

  if (!input.reviewOnly) {
    const repoMode = plugin.repoMode(outputType);
    if (repoMode === "required" && input.repoCount === 0) {
      return bad("repos", plugin.id === "coding"
        ? "At least one Git repository is required for \"Commit to repository\" tasks (or use outputType 'file' / 'result', or another workload)."
        : `The ${plugin.label.toLowerCase()} workload needs at least one Git repository.`);
    }
    if (repoMode === "hidden" && input.repoCount > 0) {
      return bad("repos", `The ${plugin.label.toLowerCase()} workload doesn't use Git repositories — remove 'repos'.`);
    }
  }

  const opts = validateWorkloadOptions(plugin.fields, input.workloadOptions);
  if (!opts.ok) return bad(opts.field, opts.message);

  const storage = parseStorageSpec({ inputs: input.storageInputs, output: input.storageOutput });
  if (!storage.ok) return bad(storage.field, storage.message);
  const allowsStorage = plugin.storage ?? { inputs: false, output: false };
  if (storage.value.inputs.length > 0 && !allowsStorage.inputs) {
    return bad("storageInputs", `The ${plugin.label.toLowerCase()} workload doesn't read inputs from storage.`);
  }
  if (storage.value.output.mode !== "local") {
    if (!allowsStorage.output) return bad("storageOutput", `The ${plugin.label.toLowerCase()} workload doesn't write outputs to storage.`);
    if (!isFileBasedOutput(outputType)) return bad("storageOutput", `Remote storage output needs a file-producing output type, not '${outputType}'.`);
  }
  const byId = new Map(ctx.storageConnections.map((c) => [c.id, c]));
  for (const [i, inp] of storage.value.inputs.entries()) {
    if (isLocalInput(inp)) continue;
    const conn = byId.get(inp.connectionId);
    if (!conn) return bad(`storageInputs[${i}].connectionId`, `No storage connection with id '${inp.connectionId}'.`);
    if (!conn.isEnabled) return bad(`storageInputs[${i}].connectionId`, `Storage connection '${inp.connectionId}' is disabled.`);
  }
  if (storage.value.output.mode !== "local") {
    const conn = byId.get(storage.value.output.connectionId!);
    if (!conn) return bad("storageOutput.connectionId", `No storage connection with id '${storage.value.output.connectionId}'.`);
    if (!conn.isEnabled) return bad("storageOutput.connectionId", `Storage connection '${conn.id}' is disabled.`);
    if (!conn.writable) return bad("storageOutput.connectionId", `Storage connection '${conn.id}' is read-only.`);
  }

  if (input.team && input.team.workload && input.team.workload !== plugin.id) {
    return bad("teamId", `That team is for the ${getWorkloadPlugin(input.team.workload)?.label.toLowerCase() ?? input.team.workload} workload, not ${plugin.label.toLowerCase()}.`);
  }

  const hasOptions = Object.keys(opts.options).length > 0;
  return {
    ok: true,
    value: {
      workload: plugin.id,
      outputType,
      workloadOptions: hasOptions ? JSON.stringify(opts.options) : null,
      storageInputs: storage.value.inputs.length > 0 ? JSON.stringify(storage.value.inputs) : null,
      storageOutput: storage.value.output.mode !== "local" ? JSON.stringify(storage.value.output) : null,
      storage: storage.value,
    },
  };
}

/** Teams offered for a workload: those tagged with it plus untagged ones. */
export function teamMatchesWorkload(team: { workload: string | null }, workload: string): boolean {
  return !team.workload || team.workload === workload;
}

/** Badge text for the board card; null for coding (the default, no badge). */
export function workloadBadge(workload: string | null | undefined): string | null {
  if (!workload || workload === DEFAULT_WORKLOAD) return null;
  return getWorkloadPlugin(workload)?.label ?? workload;
}

/**
 * The workload columns a recurring template's runs (cron, "Run now", Hail Mary) copy from
 * it, so a recurring video/design/file template spawns runs of the same kind and delivers
 * to the same place.
 */
export function templateWorkloadFields(t: {
  workload?: string | null;
  outputType?: string | null;
  workloadOptions?: string | null;
  storageInputs?: string | null;
  storageOutput?: string | null;
}) {
  return {
    workload: t.workload || DEFAULT_WORKLOAD,
    outputType: t.outputType || "repository",
    workloadOptions: t.workloadOptions ?? null,
    storageInputs: t.storageInputs ?? null,
    storageOutput: t.storageOutput ?? null,
  };
}
