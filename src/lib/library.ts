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
