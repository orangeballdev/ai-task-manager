// The Library (Settings → Library): files uploaded once for agents to use on any task, such as
// models (a Whisper .bin, a LoRA), LUTs, fonts, brand kits, logos or reference docs. Each has a
// description that tells the agent what it is and when to use it, and can be offered to every
// workload or only some. The worker lists the matching files in the system prompt by
// absolute path (nothing is copied into the workspace, so a multi-GB model costs nothing per
// task) and sets CTM_LIBRARY_DIR. Pure half; the DB/disk half is library-store.ts.
import { WORKLOAD_PLUGINS } from "../plugins/registry";
import { formatBytes, safeUploadName } from "./storage";

export const LIBRARY_DESCRIPTION_MAX = 1000;

export interface LibraryFileLike {
  id: string;
  name: string;
  description: string;
  /** JSON array of workload ids, or null for every workload. */
  workloads: string | null;
  size: number;
  /** Task whose agent saved it, null for the user's own upload. */
  sourceTaskId?: string | null;
}

export function parseLibraryWorkloads(value: string | null | undefined): string[] | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
  } catch {
    return null;
  }
}

export type LibraryFieldsResult =
  | { ok: true; value: { name?: string; description?: string; workloads?: string | null } }
  | { ok: false; error: string };

/**
 * Validates the editable fields of a library file. Every field is optional (PATCH); `workloads`
 * is `null`/`[]` for every workload, or a list of known workload ids.
 */
export function parseLibraryFields(
  body: { name?: unknown; description?: unknown; workloads?: unknown },
  knownWorkloads: string[] = WORKLOAD_PLUGINS.map((p) => p.id),
): LibraryFieldsResult {
  const value: { name?: string; description?: string; workloads?: string | null } = {};
  if (body.name !== undefined) {
    const name = safeUploadName(body.name);
    if (!name || name !== String(body.name).trim()) return { ok: false, error: "'name' must be a plain file name (no folders, not starting with a dot)." };
    value.name = name;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string") return { ok: false, error: "'description' must be text." };
    const d = body.description.trim();
    if (d.length > LIBRARY_DESCRIPTION_MAX) return { ok: false, error: `'description' is longer than ${LIBRARY_DESCRIPTION_MAX} characters.` };
    value.description = d;
  }
  if (body.workloads !== undefined) {
    if (body.workloads === null) value.workloads = null;
    else if (!Array.isArray(body.workloads) || body.workloads.some((w) => typeof w !== "string")) {
      return { ok: false, error: "'workloads' must be a list of workload ids, or null for every workload." };
    } else {
      const unknown = body.workloads.filter((w) => !knownWorkloads.includes(w));
      if (unknown.length) return { ok: false, error: `Unknown workload${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}.` };
      const ids = [...new Set(body.workloads as string[])];
      value.workloads = ids.length ? JSON.stringify(ids) : null;
    }
  }
  return { ok: true, value };
}

/** The files a task of `workload` is offered. */
export function libraryFilesForWorkload<T extends LibraryFileLike>(files: T[], workload: string | null | undefined): T[] {
  const id = workload || "coding";
  return files.filter((f) => {
    const scope = parseLibraryWorkloads(f.workloads);
    return !scope || scope.includes(id);
  });
}

/**
 * The "## Library files" system-prompt section: each file's absolute path, size and the user's
 * description. Empty when there are none.
 */
export function buildLibraryPrompt(files: LibraryFileLike[], pathOf: (f: LibraryFileLike) => string): string {
  if (files.length === 0) return "";
  const lines = [
    "## Library files",
    "",
    "The user keeps these files in the task manager's library for agents to use. They're already on this machine; use them by absolute path when they fit the task (don't download your own copy), and don't modify, move or delete them — copy one into your working directory first if you need to change it. Only use one when its description says it's relevant or the task asks for it.",
    "",
  ];
  for (const f of files) {
    lines.push(`- \`${pathOf(f)}\` (${formatBytes(f.size)})${f.description ? ` — ${f.description.replace(/\s+/g, " ")}` : ""}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Agents saving files to the Library. An agent can't write to Files or the library folder
// itself, and anything under output/ lands in Files → Task outputs, which later tasks never
// see. So when the user asks it to keep something for reuse (a voice clone, a trained model, a
// style guide), it lists the files in LIBRARY_SAVE_FILE and the worker adds them to the Library
// after a successful run (saveRequestedLibraryFiles() in the worker). Every later task of a
// matching workload is then given their paths ("## Library files").

export const LIBRARY_SAVE_FILE = ".library-save.json";
export const LIBRARY_SAVE_PROCESSED_FILE = ".library-save.processed.json";
export const MAX_LIBRARY_SAVES = 20;

export interface LibrarySaveRequest {
  /** File to save, relative to the workspace root. */
  path: string;
  /** Plain file name in the library. */
  name: string;
  description: string;
  /** JSON array of workload ids, or null for every workload (same as LibraryFile.workloads). */
  workloads: string | null;
}

/** Whether a workspace-relative path stays inside the workspace and isn't one of the worker's control files. */
function isSafeWorkspacePath(p: string): boolean {
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  const parts = p.split("/").filter((s) => s !== "" && s !== ".");
  return parts.length > 0 && !parts.includes("..");
}

/**
 * Parses LIBRARY_SAVE_FILE: a JSON array of `{ path, name?, description, workloads? }`. Bad
 * entries are dropped with a warning naming them, the rest are kept; never throws.
 */
export function parseLibrarySaveRequests(
  raw: string,
  knownWorkloads: string[] = WORKLOAD_PLUGINS.map((p) => p.id),
): { requests: LibrarySaveRequest[]; warnings: string[] } {
  const warnings: string[] = [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { requests: [], warnings: [`${LIBRARY_SAVE_FILE} isn't valid JSON, nothing was saved.`] };
  }
  if (!Array.isArray(data)) return { requests: [], warnings: [`${LIBRARY_SAVE_FILE} must be a JSON array, nothing was saved.`] };
  if (data.length > MAX_LIBRARY_SAVES) {
    warnings.push(`Only the first ${MAX_LIBRARY_SAVES} of ${data.length} entries were saved.`);
    data = data.slice(0, MAX_LIBRARY_SAVES);
  }
  const requests: LibrarySaveRequest[] = [];
  const names = new Set<string>();
  (data as unknown[]).forEach((entry, i) => {
    const label = `Entry ${i + 1}`;
    if (!entry || typeof entry !== "object") return void warnings.push(`${label} isn't an object, skipped.`);
    const e = entry as Record<string, unknown>;
    const p = typeof e.path === "string" ? e.path.trim().replace(/^\.\//, "") : "";
    if (!isSafeWorkspacePath(p)) return void warnings.push(`${label}: 'path' must be a file inside the workspace, skipped.`);
    const fields = parseLibraryFields(
      { name: e.name ?? p.split("/").pop(), description: e.description ?? "", workloads: e.workloads ?? null },
      knownWorkloads,
    );
    if (!fields.ok) return void warnings.push(`${label} (${p}): ${fields.error} Skipped.`);
    const description = fields.value.description ?? "";
    if (!description) return void warnings.push(`${label} (${p}): a description is required so later tasks know what it is. Skipped.`);
    const name = fields.value.name!;
    if (names.has(name)) return void warnings.push(`${label} (${p}): ${name} is listed twice, skipped.`);
    names.add(name);
    requests.push({ path: p, name, description, workloads: fields.value.workloads ?? null });
  });
  return { requests, warnings };
}

export type LibrarySavePlan =
  | { action: "create" }
  | { action: "replace"; id: string }
  | { action: "refuse"; reason: string };

/**
 * What saving `name` does to the library: a new name is created; a name an agent saved earlier
 * (sourceTaskId set) is replaced, so an agent can update its own asset; a file the user
 * uploaded is never overwritten.
 */
export function planLibrarySave(existing: { id: string; sourceTaskId?: string | null } | null | undefined): LibrarySavePlan {
  if (!existing) return { action: "create" };
  if (existing.sourceTaskId) return { action: "replace", id: existing.id };
  return { action: "refuse", reason: "the library already has a file you uploaded with that name" };
}

/** "## Saving files for later tasks" — appended to every run's system prompt (not rebase/PR-review runs). */
export function buildLibrarySaveSection(): string {
  return `## Saving files for later tasks
Where your files end up:
- \`output/\` is this task's result. After the run it's saved to the user's Files under "Task outputs" → this task. Later tasks don't see it.
- You can't write into the user's Files folders, Files → "Agent tools" or the library folder (\`CTM_LIBRARY_DIR\`) directly. Don't create an \`agent-tools/\` or similar folder in \`output/\` expecting it to land there: it only becomes a subfolder of this task's output.

When the user wants something kept for future tasks (a voice clone, a trained model, a LUT, a style guide, a prompt template), save it to the **Library** instead. The user sees it in Files → Agent tools and Settings → Library, and every later task is given its path automatically:
- Write a JSON array to \`${LIBRARY_SAVE_FILE}\` at the workspace root, one entry per file: \`[{"path": "work/voice/joe_voice.pt", "name": "joe_voice.pt", "description": "What it is and exactly how to use it", "workloads": ["video"]}]\`. \`path\` is relative to the workspace root; \`name\` (a plain file name) defaults to the file's own; \`workloads\` is optional (default: every workload).
- Files only, not folders. The description is all a later agent sees, so put the usage instructions there (loading code, settings, gotchas) instead of a separate README.
- The files are saved once you finish successfully, so don't wait for them. A name an agent saved before is replaced; a file the user uploaded with that name isn't, so pick another name.
- Say in your summary what you saved to the Library. Don't also put copies in \`output/\` unless they're part of the deliverable.`;
}
