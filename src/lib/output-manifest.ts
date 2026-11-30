// `output/manifest.json` — the deliverables list an agent writes at the end of a video (or any
// file-producing) run. The video plugin's afterRun hook parses it with parseOutputManifest()
// and stores the result on Task.outputManifest; the Files section and per-file review read it.
// Pure, unit-tested.

export const DELIVERABLE_TYPES = ["edit", "timeline", "graphics", "subtitles", "transcript", "youtube", "thumbnail", "other"] as const;
export type DeliverableType = (typeof DELIVERABLE_TYPES)[number];

export interface Deliverable {
  /** Path relative to output/. */
  file: string;
  type: DeliverableType;
  title?: string;
  sources?: string[];
  durationSeconds?: number;
  notes?: string;
  /** Team member (stage) that produced it, so "request changes" can resume there. */
  producedBy?: string;
}

export interface OutputManifest {
  deliverables: Deliverable[];
}

export type ManifestParse = { ok: true; manifest: OutputManifest; warnings: string[] } | { ok: false; error: string };

const MAX_DELIVERABLES = 200;

function cleanPath(p: string): string | null {
  const s = p.trim().replace(/^\.?\/+/, "").replace(/^output\//, "");
  if (!s || s.split("/").some((seg) => seg === ".." || seg === "") || s === "manifest.json") return null;
  return s;
}

/**
 * Parses the manifest text. Lenient where it can be (unknown types become "other", bad
 * entries are skipped with a warning) because a slightly-off manifest shouldn't lose the
 * deliverables that are fine. `existingFiles` (paths relative to output/), when given,
 * drops entries for files that don't exist and warns about it.
 */
export function parseOutputManifest(text: string, existingFiles?: string[]): ManifestParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `output/manifest.json is not valid JSON: ${(err as Error).message}` };
  }
  const list = Array.isArray(raw) ? raw : (raw as { deliverables?: unknown })?.deliverables;
  if (!Array.isArray(list)) return { ok: false, error: "output/manifest.json must have a \"deliverables\" array." };
  const warnings: string[] = [];
  const have = existingFiles ? new Set(existingFiles) : null;
  const seen = new Set<string>();
  const deliverables: Deliverable[] = [];
  for (const [i, e] of list.slice(0, MAX_DELIVERABLES).entries()) {
    if (!e || typeof e !== "object") { warnings.push(`deliverables[${i}] is not an object — skipped.`); continue; }
    const o = e as Record<string, unknown>;
    const file = typeof o.file === "string" ? cleanPath(o.file) : null;
    if (!file) { warnings.push(`deliverables[${i}] has no valid "file" — skipped.`); continue; }
    if (have && !have.has(file)) { warnings.push(`deliverables[${i}]: ${file} doesn't exist in output/ — skipped.`); continue; }
    if (seen.has(file)) continue;
    seen.add(file);
    const type = (DELIVERABLE_TYPES as readonly string[]).includes(o.type as string) ? (o.type as DeliverableType) : "other";
    const d: Deliverable = { file, type };
    if (typeof o.title === "string" && o.title.trim()) d.title = o.title.trim().slice(0, 200);
    if (Array.isArray(o.sources)) d.sources = o.sources.filter((s): s is string => typeof s === "string").slice(0, 100);
    if (typeof o.durationSeconds === "number" && Number.isFinite(o.durationSeconds) && o.durationSeconds >= 0) d.durationSeconds = o.durationSeconds;
    if (typeof o.notes === "string" && o.notes.trim()) d.notes = o.notes.trim().slice(0, 2000);
    if (typeof o.producedBy === "string" && o.producedBy.trim()) d.producedBy = o.producedBy.trim().slice(0, 100);
    deliverables.push(d);
  }
  if (list.length > MAX_DELIVERABLES) warnings.push(`Only the first ${MAX_DELIVERABLES} deliverables were kept.`);
  return { ok: true, manifest: { deliverables }, warnings };
}

/** Stored Task.outputManifest → manifest (lenient; null when absent/invalid). */
export function readStoredManifest(raw: string | null | undefined): OutputManifest | null {
  if (!raw) return null;
  const parsed = parseOutputManifest(raw);
  return parsed.ok ? parsed.manifest : null;
}
