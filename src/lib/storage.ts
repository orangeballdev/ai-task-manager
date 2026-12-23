// Remote storage (S3 and S3-compatible) — the pure half: task storage specs, prefix
// templating, connection validation/masking, staging decisions and the remote-output
// manifest. All I/O (AWS SDK, disk) is in src/lib/storage-runtime.ts.
//
// Credentials never leave the app/worker: they're masked by the API, never written to
// the workspace, the prompt or logs, and the agent's env never sees them.

export const STORAGE_TYPES = [{ value: "s3", label: "S3-compatible" }] as const;
export type StorageType = (typeof STORAGE_TYPES)[number]["value"];

/**
 * Which kind of S3 service a connection talks to: AWS itself (no endpoint) or any
 * S3-compatible service (R2, MinIO, B2, Wasabi, Spaces, …) at a custom endpoint. Not stored —
 * it's derived from whether `endpoint` is set, so the settings form can lead with the choice.
 */
export type S3Flavor = "aws" | "compatible";

export function s3FlavorOf(endpoint: string | null | undefined): S3Flavor {
  if (!endpoint) return "aws";
  try {
    if (new URL(endpoint).hostname.toLowerCase().endsWith(".amazonaws.com")) return "aws";
  } catch { /* not a URL — treat as compatible so the user sees and fixes it */ }
  return "compatible";
}

/** Mask returned in place of the secret by the API; posting it back keeps the stored value. */
export const STORAGE_SECRET_MASK = "••••••••";

/** A bucket input entry on a task: specific keys, or everything under a prefix. */
export interface RemoteInputSpec {
  connectionId: string;
  keys?: string[];
  prefix?: string;
}

/** A file uploaded from the user's computer (see src/lib/local-uploads.ts). */
export interface LocalInputFile {
  /** Upload id: the file's name in the uploads dir. */
  id: string;
  /** File name it gets under input/. */
  name: string;
  size: number;
}

/** Uploaded files, copied into input/ by the worker just like bucket inputs. */
export interface LocalInputSpec {
  local: LocalInputFile[];
}

/** One input entry on a task: from a storage connection, or uploaded from this computer. */
export type StorageInputSpec = RemoteInputSpec | LocalInputSpec;

export function isLocalInput(entry: StorageInputSpec): entry is LocalInputSpec {
  return "local" in entry;
}

const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_LOCAL_FILES = 100;

export function isUploadId(id: unknown): id is string {
  return typeof id === "string" && UPLOAD_ID_RE.test(id);
}

/**
 * A safe file name for an uploaded input: the base name only, no control characters,
 * not hidden and not "."/"..". Null when nothing usable is left.
 */
export function safeUploadName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
  if (!base || base.startsWith(".")) return null;
  return base;
}

export type StorageOutputMode = "local" | "remote" | "both";

export interface StorageOutputSpec {
  mode: StorageOutputMode;
  connectionId?: string;
  /** Supports {taskId}, {date} (YYYY-MM-DD), {slug} and {version} (v1, v2, …) placeholders. */
  prefix?: string;
}

export type StorageSpecParse =
  | { ok: true; value: { inputs: StorageInputSpec[]; output: StorageOutputSpec } }
  | { ok: false; field: string; message: string };

const MAX_INPUT_ENTRIES = 20;
const MAX_KEYS_PER_ENTRY = 1000;

function parseJsonish(v: unknown, field: string): { ok: true; value: unknown } | { ok: false; field: string; message: string } {
  if (typeof v !== "string") return { ok: true, value: v };
  if (!v.trim()) return { ok: true, value: null };
  try { return { ok: true, value: JSON.parse(v) }; } catch { return { ok: false, field, message: `'${field}' must be valid JSON.` }; }
}

/** Normalises an S3 key prefix: no leading slash, "" for none, otherwise ends in "/". */
export function normalizePrefix(prefix: string | null | undefined): string {
  const p = (prefix ?? "").trim().replace(/^\/+/, "");
  if (!p) return "";
  return p.endsWith("/") ? p : `${p}/`;
}

/**
 * Validates task storage settings (`storageInputs`, `storageOutput`; objects or JSON
 * strings, as sent by the form, REST and MCP, or as stored on the Task). Errors name the field.
 */
export function parseStorageSpec(input: { inputs?: unknown; output?: unknown }): StorageSpecParse {
  const inputsRaw = parseJsonish(input.inputs, "storageInputs");
  if (!inputsRaw.ok) return inputsRaw;
  const outputRaw = parseJsonish(input.output, "storageOutput");
  if (!outputRaw.ok) return outputRaw;

  const inputs: StorageInputSpec[] = [];
  if (inputsRaw.value !== null && inputsRaw.value !== undefined) {
    if (!Array.isArray(inputsRaw.value)) return { ok: false, field: "storageInputs", message: "'storageInputs' must be an array." };
    if (inputsRaw.value.length > MAX_INPUT_ENTRIES) {
      return { ok: false, field: "storageInputs", message: `'storageInputs' can have at most ${MAX_INPUT_ENTRIES} entries.` };
    }
    for (const [i, raw] of inputsRaw.value.entries()) {
      const f = `storageInputs[${i}]`;
      if (!raw || typeof raw !== "object") return { ok: false, field: f, message: `'${f}' must be an object.` };
      const e = raw as Record<string, unknown>;
      if (e.local !== undefined) {
        const local = parseLocalInput(e.local, `${f}.local`);
        if (!local.ok) return local;
        inputs.push({ local: local.files });
        continue;
      }
      if (typeof e.connectionId !== "string" || !e.connectionId.trim()) {
        return { ok: false, field: `${f}.connectionId`, message: `'${f}.connectionId' is required.` };
      }
      const hasKeys = e.keys !== undefined && e.keys !== null;
      const hasPrefix = typeof e.prefix === "string";
      if (hasKeys === hasPrefix) {
        return { ok: false, field: f, message: `'${f}' needs either 'keys' (a list of object keys) or 'prefix', not both.` };
      }
      if (hasKeys) {
        if (!Array.isArray(e.keys) || e.keys.length === 0 || !e.keys.every((k) => typeof k === "string" && k.trim() && !k.endsWith("/"))) {
          return { ok: false, field: `${f}.keys`, message: `'${f}.keys' must be a non-empty array of object keys.` };
        }
        if (e.keys.length > MAX_KEYS_PER_ENTRY) {
          return { ok: false, field: `${f}.keys`, message: `'${f}.keys' can list at most ${MAX_KEYS_PER_ENTRY} keys — pick a prefix instead.` };
        }
        const keys = [...new Set((e.keys as string[]).map((k) => k.trim().replace(/^\/+/, "")))];
        if (keys.some(unsafeKey)) return { ok: false, field: `${f}.keys`, message: `'${f}.keys' contains a key with '..' segments.` };
        inputs.push({ connectionId: e.connectionId.trim(), keys });
      } else {
        const prefix = normalizePrefix(e.prefix as string);
        if (unsafeKey(prefix)) return { ok: false, field: `${f}.prefix`, message: `'${f}.prefix' can't contain '..' segments.` };
        inputs.push({ connectionId: e.connectionId.trim(), prefix });
      }
    }
  }

  let output: StorageOutputSpec = { mode: "local" };
  const o = outputRaw.value;
  if (o !== null && o !== undefined) {
    if (typeof o !== "object" || Array.isArray(o)) return { ok: false, field: "storageOutput", message: "'storageOutput' must be an object." };
    const e = o as Record<string, unknown>;
    const mode = e.mode ?? "local";
    if (mode !== "local" && mode !== "remote" && mode !== "both") {
      return { ok: false, field: "storageOutput.mode", message: "'storageOutput.mode' must be 'local', 'remote' or 'both'." };
    }
    if (mode !== "local") {
      if (typeof e.connectionId !== "string" || !e.connectionId.trim()) {
        return { ok: false, field: "storageOutput.connectionId", message: "'storageOutput.connectionId' is required when the output goes to remote storage." };
      }
      const prefix = typeof e.prefix === "string" ? e.prefix.trim() : "";
      const unknownPlaceholder = prefix.match(/\{(?!taskId\}|date\}|slug\}|version\})[^}]*\}/);
      if (unknownPlaceholder) {
        return { ok: false, field: "storageOutput.prefix", message: `'storageOutput.prefix' has an unknown placeholder ${unknownPlaceholder[0]} (use {taskId}, {date}, {slug} or {version}).` };
      }
      if (unsafeKey(prefix)) return { ok: false, field: "storageOutput.prefix", message: "'storageOutput.prefix' can't contain '..' segments." };
      output = { mode, connectionId: e.connectionId.trim(), prefix };
    }
  }
  return { ok: true, value: { inputs, output } };
}

/**
 * Upload ids referenced by a stored `Task.storageInputs` (JSON). Lenient: malformed
 * JSON or entries yield nothing, so cleanup never trips over an old or odd row.
 */
export function uploadIdsIn(raw: string | null | undefined): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const ids: string[] = [];
  for (const entry of parsed) {
    const local = entry && typeof entry === "object" ? (entry as { local?: unknown }).local : undefined;
    if (!Array.isArray(local)) continue;
    for (const f of local) {
      const id = f && typeof f === "object" ? (f as { id?: unknown }).id : undefined;
      if (isUploadId(id)) ids.push(id);
    }
  }
  return ids;
}

/**
 * Which files in the uploads dir to delete in a periodic sweep: those no task references
 * that are older than `graceMs` (so a file uploaded on a form that hasn't been submitted
 * yet survives). Names that aren't upload ids are left alone.
 */
export function selectOrphanUploads(
  files: { name: string; mtimeMs: number }[],
  referenced: ReadonlySet<string>,
  now: number,
  graceMs: number,
): string[] {
  return files.filter((f) => isUploadId(f.name) && !referenced.has(f.name) && now - f.mtimeMs >= graceMs).map((f) => f.name);
}

function parseLocalInput(raw: unknown, f: string): { ok: true; files: LocalInputFile[] } | { ok: false; field: string; message: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, field: f, message: `'${f}' must be a non-empty array of uploaded files.` };
  if (raw.length > MAX_LOCAL_FILES) return { ok: false, field: f, message: `'${f}' can have at most ${MAX_LOCAL_FILES} files.` };
  const files: LocalInputFile[] = [];
  const names = new Set<string>();
  for (const [j, item] of raw.entries()) {
    const g = `${f}[${j}]`;
    const o = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    if (!isUploadId(o.id)) return { ok: false, field: `${g}.id`, message: `'${g}.id' must be an upload id.` };
    const name = safeUploadName(o.name);
    if (!name || name !== o.name) return { ok: false, field: `${g}.name`, message: `'${g}.name' must be a plain file name.` };
    if (names.has(name)) return { ok: false, field: `${g}.name`, message: `'${g}.name' is used by another uploaded file.` };
    if (typeof o.size !== "number" || !Number.isInteger(o.size) || o.size < 0) {
      return { ok: false, field: `${g}.size`, message: `'${g}.size' must be a whole number of bytes.` };
    }
    names.add(name);
    files.push({ id: o.id, name, size: o.size });
  }
  return { ok: true, files };
}

function unsafeKey(key: string): boolean {
  return key.split("/").some((seg) => seg === ".." || seg === ".");
}

/** Lenient read of stored specs (worker/UI); invalid → empty/local. */
export function readStoredStorageSpec(task: { storageInputs?: string | null; storageOutput?: string | null }): { inputs: StorageInputSpec[]; output: StorageOutputSpec } {
  const parsed = parseStorageSpec({ inputs: task.storageInputs, output: task.storageOutput });
  return parsed.ok ? parsed.value : { inputs: [], output: { mode: "local" } };
}

/** A URL/path-safe slug of a task title. */
export function slugifyTitle(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 50).replace(/-+$/, "") || "task";
}

/**
 * Expands `{taskId}`, `{date}`, `{slug}` and `{version}` (`v1`, `v2`, …) in an output prefix,
 * prepends the connection's default prefix when the task's prefix is empty, and normalises the
 * result. A prefix without `{version}` gets the version as its last folder, so a revised task
 * never overwrites the objects of an earlier version.
 */
export function renderOutputPrefix(
  template: string | null | undefined,
  vars: { taskId: string; title: string; now: Date; version: number },
  connectionDefaultPrefix?: string | null,
): string {
  const t = (template ?? "").trim() || `${normalizePrefix(connectionDefaultPrefix)}{date}/{slug}-{taskId}`;
  const date = vars.now.toISOString().slice(0, 10);
  const versioned = t.includes("{version}") ? t : `${normalizePrefix(t)}{version}`;
  return normalizePrefix(
    versioned.replaceAll("{version}", `v${vars.version}`).replaceAll("{taskId}", vars.taskId).replaceAll("{date}", date).replaceAll("{slug}", slugifyTitle(vars.title)),
  );
}

/**
 * Where an input object lands under workspace/input/: the key relative to the entry's
 * prefix (keys picked one by one keep just their file name). Null for keys that would
 * escape the input dir.
 */
export function inputRelativePath(key: string, entry: RemoteInputSpec): string | null {
  let rel: string;
  if (entry.prefix !== undefined) {
    rel = key.startsWith(entry.prefix) ? key.slice(entry.prefix.length) : key;
  } else {
    rel = key.split("/").pop() ?? key;
  }
  rel = rel.replace(/^\/+/, "");
  if (!rel || rel.endsWith("/") || unsafeKey(rel)) return null;
  return rel;
}

export interface RemoteObject {
  key: string;
  size: number;
  etag?: string | null;
}

export interface LocalFileState {
  size: number;
  /** ETag recorded in the staging state file when it was downloaded, if any. */
  etag?: string | null;
}

/**
 * Staging resume decision: on a retry, an input already on disk with the same size (and,
 * when both sides know it, the same ETag) is skipped instead of downloaded again.
 */
export function shouldDownloadInput(remote: RemoteObject, local: LocalFileState | null, isRetry: boolean): boolean {
  if (!local) return true;
  if (!isRetry) return true;
  if (local.size !== remote.size) return true;
  if (remote.etag && local.etag && stripEtag(remote.etag) !== stripEtag(local.etag)) return true;
  return false;
}

export function stripEtag(etag: string): string {
  return etag.replace(/^W\//, "").replace(/"/g, "");
}

/** Fails early when the inputs won't fit (with a 10% + 512 MB safety margin). */
export function checkDiskSpace(neededBytes: number, freeBytes: number): { ok: true } | { ok: false; message: string } {
  const margin = Math.ceil(neededBytes * 0.1) + 512 * 1024 * 1024;
  if (neededBytes + margin <= freeBytes) return { ok: true };
  return {
    ok: false,
    message: `Not enough free disk space to stage the inputs: need ${formatBytes(neededBytes)} (+${formatBytes(margin)} headroom), only ${formatBytes(freeBytes)} free in the workspaces volume.`,
  };
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? v : v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

/** Errors worth retrying an S3 call for (throttling, 5xx, network resets). */
export function isTransientStorageError(err: unknown): boolean {
  const e = err as { name?: string; code?: string; $metadata?: { httpStatusCode?: number }; $retryable?: unknown };
  const status = e?.$metadata?.httpStatusCode;
  if (status && (status >= 500 || status === 429 || status === 408)) return true;
  if (e?.$retryable) return true;
  const name = `${e?.name ?? ""} ${e?.code ?? ""}`;
  return /Throttl|SlowDown|RequestTimeout|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|NetworkingError|TimeoutError/i.test(name);
}

export function retryDelayMs(attempt: number): number {
  return Math.min(30_000, 500 * 2 ** attempt);
}

// ── Remote outputs ─────────────────────────────────────────────────────────────────────

export interface RemoteOutputFile {
  /** Path relative to output/, e.g. "final.mp4" or "variant-1/index.html". */
  path: string;
  key: string;
  size: number;
  etag?: string | null;
  contentType?: string | null;
  /** Also saved in the local Files section (small sidecars, or mode "both"). */
  local?: boolean;
}

export interface RemoteOutputManifest {
  connectionId: string;
  connectionName?: string;
  bucket: string;
  prefix: string;
  uploadedAt: string;
  files: RemoteOutputFile[];
  /** Which version of the task's output this is. Missing on uploads from before versions had their own prefix. */
  version?: number;
  /**
   * Uploaded from a run that didn't finish. The task's next upload reuses this prefix (so the
   * same keys are overwritten rather than copied under a second prefix) and replaces the manifest.
   */
  pending?: boolean;
}

export function parseRemoteOutputs(raw: string | null | undefined): RemoteOutputManifest | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as RemoteOutputManifest;
    if (!v || typeof v !== "object" || typeof v.bucket !== "string" || !Array.isArray(v.files)) return null;
    return { ...v, files: v.files.filter((f) => f && typeof f.key === "string" && typeof f.path === "string") };
  } catch {
    return null;
  }
}

/** Small sidecar files (transcripts, XML, thumbnails, notes) also kept locally for remote-only outputs. */
export const SIDECAR_MAX_BYTES = 5 * 1024 * 1024;
const SIDECAR_EXTENSIONS = new Set([
  "srt", "vtt", "txt", "md", "json", "xml", "fcpxml", "edl", "csv", "html", "htm", "jpg", "jpeg", "png", "webp", "gif", "svg",
]);

export function isSidecarFile(name: string, size: number): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return size <= SIDECAR_MAX_BYTES && SIDECAR_EXTENSIONS.has(ext);
}

/** Whether a produced output file should (also) be saved in the local Files section. */
export function keepOutputLocally(mode: StorageOutputMode, name: string, size: number): boolean {
  if (mode !== "remote") return true;
  return isSidecarFile(name, size);
}

const CONTENT_TYPES: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml",
  srt: "application/x-subrip", vtt: "text/vtt", txt: "text/plain", md: "text/markdown", json: "application/json",
  xml: "application/xml", fcpxml: "application/xml", html: "text/html", htm: "text/html", xhtml: "application/xhtml+xml", csv: "text/csv", pdf: "application/pdf",
  zip: "application/zip",
};

export function contentTypeFor(name: string): string {
  return CONTENT_TYPES[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

export function isVideoName(name: string): boolean {
  return /^video\//.test(contentTypeFor(name));
}

export function s3Uri(bucket: string, key: string): string {
  return `s3://${bucket}/${key}`;
}

/** Link to the object in the provider's console. Only AWS has a predictable one. */
export function bucketConsoleUrl(conn: { endpoint?: string | null; region: string; bucket: string }, key: string): string | null {
  if (conn.endpoint) return null;
  const dir = key.includes("/") ? key.slice(0, key.lastIndexOf("/") + 1) : "";
  return `https://s3.console.aws.amazon.com/s3/buckets/${encodeURIComponent(conn.bucket)}?region=${encodeURIComponent(conn.region)}&prefix=${encodeURIComponent(dir)}`;
}

// ── Connections ────────────────────────────────────────────────────────────────────────

export interface StorageConnectionInput {
  name: string;
  type: StorageType;
  bucket: string;
  region: string;
  endpoint: string | null;
  forcePathStyle: boolean;
  credentialSource: "keys" | "environment";
  accessKeyId: string | null;
  secretAccessKey: string | null;
  defaultPrefix: string | null;
  writable: boolean;
  isEnabled: boolean;
}

export type ConnectionParse = { ok: true; value: StorageConnectionInput } | { ok: false; field: string; message: string };

/**
 * Validates the Settings → Storage form / `POST`/`PUT /api/storage-connections`. On update,
 * `existing` supplies the stored secret so the mask (or an empty field) keeps it.
 */
export function parseStorageConnectionInput(
  body: Record<string, unknown>,
  existing?: { secretAccessKey: string | null } | null,
): ConnectionParse {
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const name = str(body.name);
  if (!name) return { ok: false, field: "name", message: "Name is required." };
  if (name.length > 100) return { ok: false, field: "name", message: "Name is too long (100 characters max)." };
  const type = str(body.type) || "s3";
  if (!STORAGE_TYPES.some((t) => t.value === type)) return { ok: false, field: "type", message: `Unknown storage type '${type}'.` };
  const bucket = str(body.bucket);
  if (!/^[a-z0-9][a-z0-9.\-_]{1,254}$/i.test(bucket)) return { ok: false, field: "bucket", message: "Bucket must be a valid bucket name." };
  const region = str(body.region) || "us-east-1";
  if (!/^[a-z0-9-]+$/i.test(region)) return { ok: false, field: "region", message: "Region looks invalid (e.g. us-east-1, auto)." };
  let endpoint: string | null = str(body.endpoint) || null;
  if (endpoint) {
    try {
      const u = new URL(endpoint);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
      endpoint = u.toString().replace(/\/$/, "");
    } catch {
      return { ok: false, field: "endpoint", message: "Endpoint must be an http(s) URL, e.g. https://<account>.r2.cloudflarestorage.com." };
    }
  }
  const credentialSource = body.credentialSource === "environment" ? "environment" : "keys";
  let accessKeyId: string | null = null;
  let secretAccessKey: string | null = null;
  if (credentialSource === "keys") {
    accessKeyId = str(body.accessKeyId) || null;
    const secretIn = typeof body.secretAccessKey === "string" ? body.secretAccessKey : "";
    secretAccessKey = !secretIn || secretIn === STORAGE_SECRET_MASK ? (existing?.secretAccessKey ?? null) : secretIn.trim();
    if (!accessKeyId) return { ok: false, field: "accessKeyId", message: "Access key ID is required (or choose \"Use the worker's environment\")." };
    if (!secretAccessKey) return { ok: false, field: "secretAccessKey", message: "Secret access key is required." };
  }
  const defaultPrefix = normalizePrefix(str(body.defaultPrefix)) || null;
  if (defaultPrefix && unsafeKey(defaultPrefix)) return { ok: false, field: "defaultPrefix", message: "Default prefix can't contain '..' segments." };
  return {
    ok: true,
    value: {
      name, type: type as StorageType, bucket, region, endpoint,
      forcePathStyle: body.forcePathStyle === true,
      credentialSource, accessKeyId, secretAccessKey, defaultPrefix,
      writable: body.writable !== false,
      isEnabled: body.isEnabled !== false,
    },
  };
}

/** A connection as returned by the API: the secret replaced by the mask. */
export function maskStorageConnection<T extends { secretAccessKey: string | null }>(conn: T): Omit<T, "secretAccessKey"> & { secretAccessKey: string | null; hasSecret: boolean } {
  return { ...conn, secretAccessKey: conn.secretAccessKey ? STORAGE_SECRET_MASK : null, hasSecret: Boolean(conn.secretAccessKey) };
}

/** What MCP's list_storage_connections returns: no credentials at all. */
export function publicStorageConnection(conn: {
  id: string; name: string; type: string; bucket: string; region: string; endpoint: string | null;
  defaultPrefix: string | null; writable: boolean; isEnabled: boolean; credentialSource: string;
}) {
  return {
    id: conn.id, name: conn.name, type: conn.type, bucket: conn.bucket, region: conn.region,
    endpoint: conn.endpoint, defaultPrefix: conn.defaultPrefix, writable: conn.writable, enabled: conn.isEnabled,
    credentials: conn.credentialSource === "environment" ? "worker environment" : "access key",
  };
}
