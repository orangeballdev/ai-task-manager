/**
 * Remote storage (S3 and S3-compatible) — the I/O half. Talks to AWS SDK (`@aws-sdk/client-s3`,
 * `@aws-sdk/lib-storage`, `@aws-sdk/s3-request-presigner`) and the local disk, used by both the
 * worker (staging task inputs, uploading outputs) and the app (Settings → Storage: browsing a
 * bucket, testing a connection, presigning a download). Pure helpers (specs, prefix templating,
 * validation/masking, staging/keep decisions) live in `src/lib/storage.ts`.
 *
 * Credentials never leave this module in a readable form: they're read off the connection row,
 * handed straight to the S3 SDK client, and never included in a log line, thrown error or span
 * attribute. `credentialSource: "environment"` uses the SDK's default provider chain (env vars,
 * shared config file, instance/pod role) instead of the stored keys.
 */
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { pipeline } from "stream/promises";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { trace, SpanStatusCode, context, type Attributes, type Span } from "@opentelemetry/api";
import {
  contentTypeFor,
  formatBytes,
  inputRelativePath,
  isLocalInput,
  isTransientStorageError,
  keepOutputLocally,
  normalizePrefix,
  renderOutputPrefix,
  retryDelayMs,
  shouldDownloadInput,
  stripEtag,
  checkDiskSpace,
  type RemoteOutputFile,
  type RemoteOutputManifest,
  type StorageInputSpec,
  type StorageOutputSpec,
} from "./storage";
import { uploadPath } from "./local-uploads";
import { buildVersionManifest } from "./output-manifest";
import { loadRemoteManifest, nextOutputVersion, readManifestText } from "./task-files-runtime";

const tracer = trace.getTracer("ctm-worker");

async function withStorageSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  const span = tracer.startSpan(name, { attributes });
  try {
    return await context.with(trace.setSpan(context.active(), span), () => fn(span));
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
    if (err instanceof Error) span.recordException(err);
    throw err;
  } finally {
    span.end();
  }
}

function errorMessage(err: unknown): string {
  // Never surface the raw SDK error object — it can carry request metadata we don't
  // want in a log line. Just the message (AWS SDK errors never put secrets in `message`).
  return err instanceof Error ? err.message : String(err);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** The subset of a `StorageConnection` row the runtime needs. */
export interface Conn {
  id: string;
  name: string;
  type: string;
  bucket: string;
  region: string;
  endpoint: string | null;
  forcePathStyle: boolean;
  credentialSource: string;
  accessKeyId: string | null;
  secretAccessKey: string | null;
  defaultPrefix: string | null;
  writable: boolean;
  isEnabled: boolean;
}

/** Builds an S3 client for a connection. `credentialSource: "environment"` defers to the SDK's
 * default provider chain instead of passing explicit keys. */
export function s3ClientFor(conn: Conn): S3Client {
  const config: S3ClientConfig = {
    region: conn.region || "us-east-1",
    forcePathStyle: conn.forcePathStyle,
  };
  if (conn.endpoint) config.endpoint = conn.endpoint;
  if (conn.credentialSource === "keys") {
    if (!conn.accessKeyId || !conn.secretAccessKey) {
      throw new Error(`Storage connection "${conn.name}" has no stored credentials.`);
    }
    config.credentials = { accessKeyId: conn.accessKeyId, secretAccessKey: conn.secretAccessKey };
  }
  return new S3Client(config);
}

export interface ListedObject {
  key: string;
  size: number;
  lastModified: string | null;
  etag: string | null;
}

export interface ListStorageObjectsResult {
  prefixes: string[];
  objects: ListedObject[];
  nextToken: string | null;
}

/** One page of a bucket listing under `opts.prefix`, folder-style (`Delimiter: "/"`). */
export async function listStorageObjects(
  conn: Conn,
  opts: { prefix?: string; continuationToken?: string; maxKeys?: number } = {},
): Promise<ListStorageObjectsResult> {
  const client = s3ClientFor(conn);
  const res = await client.send(
    new ListObjectsV2Command({
      Bucket: conn.bucket,
      Prefix: opts.prefix || undefined,
      Delimiter: "/",
      ContinuationToken: opts.continuationToken || undefined,
      MaxKeys: opts.maxKeys ?? 1000,
    }),
  );
  return {
    prefixes: (res.CommonPrefixes ?? []).map((p) => p.Prefix).filter((p): p is string => Boolean(p)),
    objects: (res.Contents ?? [])
      .filter((o) => o.Key && o.Key !== opts.prefix)
      .map((o) => ({
        key: o.Key as string,
        size: o.Size ?? 0,
        lastModified: o.LastModified ? o.LastModified.toISOString() : null,
        etag: o.ETag ? stripEtag(o.ETag) : null,
      })),
    nextToken: res.IsTruncated ? res.NextContinuationToken ?? null : null,
  };
}

async function headObject(client: S3Client, bucket: string, key: string): Promise<{ size: number; etag: string | null } | null> {
  try {
    const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return { size: res.ContentLength ?? 0, etag: res.ETag ? stripEtag(res.ETag) : null };
  } catch (err) {
    const name = (err as { name?: string })?.name ?? "";
    if (name === "NotFound" || name === "NoSuchKey") return null;
    throw err;
  }
}

export interface TestStep {
  name: string;
  ok: boolean;
  message: string;
}

/** Probes a connection: lists one key under its default prefix, then (if writable) puts and
 * deletes a small probe object. Never throws — every step's result is reported. */
export async function testStorageConnection(conn: Conn): Promise<{ ok: boolean; steps: TestStep[] }> {
  const steps: TestStep[] = [];
  let client: S3Client;
  try {
    client = s3ClientFor(conn);
  } catch (err) {
    steps.push({ name: "Configure client", ok: false, message: errorMessage(err) });
    return { ok: false, steps };
  }

  try {
    const res = await listStorageObjects(conn, { prefix: conn.defaultPrefix || undefined, maxKeys: 1 });
    const scope = conn.defaultPrefix ? ` under "${conn.defaultPrefix}"` : "";
    steps.push({
      name: "List objects",
      ok: true,
      message: `Connected to bucket "${conn.bucket}"${scope}. ${res.objects.length + res.prefixes.length} item(s) visible.`,
    });
  } catch (err) {
    steps.push({ name: "List objects", ok: false, message: errorMessage(err) });
    return { ok: false, steps };
  }

  if (conn.writable) {
    const probeKey = `${normalizePrefix(conn.defaultPrefix)}.ctm-write-test-${Math.random().toString(36).slice(2, 10)}`;
    try {
      await client.send(new PutObjectCommand({ Bucket: conn.bucket, Key: probeKey, Body: "ai-task-manager connection test", ContentType: "text/plain" }));
      steps.push({ name: "Write object", ok: true, message: `Wrote a probe object (${probeKey}).` });
      try {
        await client.send(new DeleteObjectCommand({ Bucket: conn.bucket, Key: probeKey }));
        steps.push({ name: "Delete object", ok: true, message: "Cleaned up the probe object." });
      } catch (err) {
        steps.push({ name: "Delete object", ok: false, message: errorMessage(err) });
      }
    } catch (err) {
      steps.push({ name: "Write object", ok: false, message: errorMessage(err) });
    }
  }

  return { ok: steps.every((s) => s.ok), steps };
}

/** A time-limited URL for downloading one object, without giving out the connection's credentials. */
export async function presignDownloadUrl(
  conn: Conn,
  key: string,
  opts: { expiresIn?: number; filename?: string; inline?: boolean } = {},
): Promise<string> {
  const client = s3ClientFor(conn);
  const dispositionType = opts.inline ? "inline" : "attachment";
  const filenamePart = opts.filename ? `; filename="${encodeURIComponent(opts.filename)}"` : "";
  const command = new GetObjectCommand({
    Bucket: conn.bucket,
    Key: key,
    ResponseContentDisposition: `${dispositionType}${filenamePart}`,
  });
  return getSignedUrl(client, command, { expiresIn: opts.expiresIn ?? 300 });
}

export type StorageLog = (message: string, level?: "info" | "system" | "error") => Promise<void>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaLike = any;

const MAX_TRANSFER_ATTEMPTS = 5;

interface PlannedInput {
  /** Bucket inputs: the connection to download from. */
  conn?: Conn;
  /** Uploaded inputs: the file to copy from (the uploads dir). */
  source?: string;
  key: string;
  relPath: string;
  size: number;
  etag: string | null;
}

interface EtagSidecarEntry {
  size: number;
  etag: string | null;
}

async function readEtagSidecar(sidecarPath: string): Promise<Record<string, EtagSidecarEntry>> {
  try {
    const raw = await fsp.readFile(sidecarPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function writeEtagSidecar(sidecarPath: string, state: Record<string, EtagSidecarEntry>): Promise<void> {
  try {
    await fsp.writeFile(sidecarPath, JSON.stringify(state), "utf8");
  } catch {
    /* best effort — a missing sidecar just means the next retry re-downloads everything */
  }
}

/**
 * Downloads a task's remote inputs into `workspacePath/input/`, preserving each entry's
 * relative layout. Checks free disk space before starting, and on retry skips files already
 * on disk with a matching size/ETag (recorded in `input/.ctm-etags.json`).
 */
export async function stageStorageInputs(opts: {
  prisma: PrismaLike;
  taskId: string;
  workspacePath: string;
  inputs: StorageInputSpec[];
  isRetry: boolean;
  log: StorageLog;
}): Promise<{ ok: true; files: { path: string; size: number }[]; bytes: number; durationMs: number } | { ok: false; error: string }> {
  const { prisma, taskId, workspacePath, inputs, isRetry, log } = opts;
  if (inputs.length === 0) return { ok: true, files: [], bytes: 0, durationMs: 0 };

  const startedAt = Date.now();
  return withStorageSpan(
    "storage.stage_inputs",
    { "ctm.task.id": taskId, "ctm.storage.direction": "download" },
    async (span) => {
      const inputDir = path.join(workspacePath, "input");
      await fsp.mkdir(inputDir, { recursive: true });
      const sidecarPath = path.join(inputDir, ".ctm-etags.json");
      const etagState = isRetry ? await readEtagSidecar(sidecarPath) : {};

      const connCache = new Map<string, Conn>();
      const planned: PlannedInput[] = [];

      for (const entry of inputs) {
        if (isLocalInput(entry)) {
          for (const file of entry.local) {
            const source = uploadPath(file.id);
            let actual = -1;
            try { if (source) actual = (await fsp.stat(source)).size; } catch { /* missing */ }
            if (!source || actual < 0) return { ok: false, error: `Uploaded file "${file.name}" was not found — upload it again.` };
            if (actual !== file.size) return { ok: false, error: `Uploaded file "${file.name}" is incomplete (${formatBytes(actual)} of ${formatBytes(file.size)}) — upload it again.` };
            planned.push({ source, key: file.name, relPath: file.name, size: file.size, etag: `upload:${file.id}` });
          }
          continue;
        }
        let conn = connCache.get(entry.connectionId);
        if (!conn) {
          const row: Conn | null = await prisma.storageConnection.findUnique({ where: { id: entry.connectionId } });
          if (!row) return { ok: false, error: `Storage connection "${entry.connectionId}" was not found.` };
          conn = row;
          connCache.set(entry.connectionId, row);
          span.setAttribute("ctm.storage.connection.id", conn.id);
          span.setAttribute("ctm.storage.type", conn.type);
          span.setAttribute("ctm.storage.bucket", conn.bucket);
        }

        if (entry.keys) {
          const client = s3ClientFor(conn);
          for (const key of entry.keys) {
            const head = await headObject(client, conn.bucket, key);
            if (!head) return { ok: false, error: `Object "${key}" was not found in bucket "${conn.bucket}".` };
            const rel = inputRelativePath(key, entry);
            if (!rel) continue;
            planned.push({ conn, key, relPath: rel, size: head.size, etag: head.etag });
          }
        } else {
          let token: string | undefined;
          do {
            const page = await listStorageObjects(conn, { prefix: entry.prefix, continuationToken: token, maxKeys: 1000 });
            for (const obj of page.objects) {
              const rel = inputRelativePath(obj.key, entry);
              if (!rel) continue;
              planned.push({ conn, key: obj.key, relPath: rel, size: obj.size, etag: obj.etag });
            }
            token = page.nextToken ?? undefined;
          } while (token);
        }
      }

      // Decide what actually needs downloading (retry resume), then fail early if there's
      // not enough free disk space for what's left to fetch.
      const toDownload: PlannedInput[] = [];
      for (const file of planned) {
        const localPath = path.join(inputDir, ...file.relPath.split("/"));
        let localState: { size: number; etag?: string | null } | null = null;
        if (fs.existsSync(localPath)) {
          try {
            const stat = await fsp.stat(localPath);
            localState = { size: stat.size, etag: etagState[file.relPath]?.etag ?? null };
          } catch {
            localState = null;
          }
        }
        if (shouldDownloadInput({ key: file.key, size: file.size, etag: file.etag }, localState, isRetry)) {
          toDownload.push(file);
        }
      }

      const neededBytes = toDownload.reduce((sum, f) => sum + f.size, 0);
      try {
        const stat = await fsp.statfs(workspacePath);
        const freeBytes = (stat.bavail ?? stat.bfree) * stat.bsize;
        const spaceCheck = checkDiskSpace(neededBytes, freeBytes);
        if (!spaceCheck.ok) return { ok: false, error: spaceCheck.message };
      } catch {
        /* statfs unsupported on this platform/filesystem — proceed without the pre-check */
      }

      const resultFiles: { path: string; size: number }[] = [];
      let bytes = 0;
      for (const file of planned) {
        const relParts = file.relPath.split("/");
        const localPath = path.join(inputDir, ...relParts);
        const needsDownload = toDownload.includes(file);
        if (needsDownload) {
          await fsp.mkdir(path.dirname(localPath), { recursive: true });
          if (file.source) {
            // Uploaded file: a hard link when the uploads dir and workspace share a
            // filesystem (instant, no extra space), otherwise a copy.
            try {
              await fsp.rm(localPath, { force: true });
              try { await fsp.link(file.source, localPath); } catch { await fsp.copyFile(file.source, localPath); }
            } catch (err) {
              return { ok: false, error: `Failed to copy uploaded file "${file.key}" into input/: ${errorMessage(err)}` };
            }
            await log(`Copied ${file.relPath} (${formatBytes(file.size)})`, "info");
            etagState[file.relPath] = { size: file.size, etag: file.etag };
            bytes += file.size;
            resultFiles.push({ path: path.join("input", ...relParts), size: file.size });
            continue;
          }
          const conn = file.conn!;
          let attempt = 0;
          for (;;) {
            try {
              const client = s3ClientFor(conn);
              const res = await client.send(new GetObjectCommand({ Bucket: conn.bucket, Key: file.key }));
              const body = res.Body;
              if (!body) throw new Error(`empty response body for "${file.key}"`);
              await pipeline(body as NodeJS.ReadableStream, fs.createWriteStream(localPath));
              break;
            } catch (err) {
              if (isTransientStorageError(err) && attempt < MAX_TRANSFER_ATTEMPTS) {
                attempt++;
                await sleep(retryDelayMs(attempt));
                continue;
              }
              return { ok: false, error: `Failed to download "${file.key}" from bucket "${conn.bucket}": ${errorMessage(err)}` };
            }
          }
          await log(`Downloaded ${file.relPath} (${formatBytes(file.size)})`, "info");
        } else {
          await log(`Skipped ${file.relPath} (already staged, ${formatBytes(file.size)})`, "info");
        }
        etagState[file.relPath] = { size: file.size, etag: file.etag };
        bytes += file.size;
        resultFiles.push({ path: path.join("input", ...relParts), size: file.size });
      }

      await writeEtagSidecar(sidecarPath, etagState);
      span.setAttribute("ctm.storage.files", resultFiles.length);
      span.setAttribute("ctm.storage.bytes", bytes);
      return { ok: true, files: resultFiles, bytes, durationMs: Date.now() - startedAt };
    },
  );
}

interface LocalOutputFile {
  relPath: string;
  absPath: string;
  size: number;
  /** Uploaded instead of what's on disk (the version's manifest.json). */
  content?: Buffer;
}

async function listOutputFiles(dir: string, relBase = ""): Promise<LocalOutputFile[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: LocalOutputFile[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listOutputFiles(abs, rel)));
    } else if (entry.isFile()) {
      const stat = await fsp.stat(abs);
      out.push({ relPath: rel, absPath: abs, size: stat.size });
    }
  }
  return out;
}

/**
 * Uploads everything under `workspacePath/output/` to the output's remote connection, verifies
 * each upload with a HeadObject size check, and writes the resulting manifest onto the task
 * (`Task.remoteOutputs`). Every version gets its own `v<N>/` prefix (renderOutputPrefix()) with
 * the complete set of files and its own manifest.json, like the version folders in Files.
 *
 * `partial`: the run didn't finish; the manifest is marked `pending`. Whenever the task's
 * current manifest is pending and on the same connection, this upload reuses its prefix, so a
 * resumed or retried run overwrites the same objects instead of copying them under a new
 * (date-based) prefix, and its manifest replaces the pending one.
 */
export async function uploadStorageOutputs(opts: {
  prisma: PrismaLike;
  taskId: string;
  title: string;
  workspacePath: string;
  output: StorageOutputSpec;
  log: StorageLog;
  partial?: boolean;
}): Promise<{ ok: true; manifest: RemoteOutputManifest; bytes: number; durationMs: number } | { ok: false; error: string }> {
  const { prisma, taskId, title, workspacePath, output, log } = opts;
  const partial = Boolean(opts.partial);
  if (output.mode === "local" || !output.connectionId) {
    return { ok: true, manifest: { connectionId: "", bucket: "", prefix: "", uploadedAt: new Date().toISOString(), files: [] }, bytes: 0, durationMs: 0 };
  }

  const conn: Conn | null = await prisma.storageConnection.findUnique({ where: { id: output.connectionId } });
  if (!conn) return { ok: false, error: `Storage connection "${output.connectionId}" was not found.` };
  if (!conn.isEnabled) return { ok: false, error: `Storage connection "${conn.name}" is disabled.` };
  if (!conn.writable) return { ok: false, error: `Storage connection "${conn.name}" is not writable.` };

  const outputDir = path.join(workspacePath, "output");
  const files = await listOutputFiles(outputDir);
  if (files.length === 0) {
    return { ok: true, manifest: { connectionId: conn.id, connectionName: conn.name, bucket: conn.bucket, prefix: "", uploadedAt: new Date().toISOString(), files: [] }, bytes: 0, durationMs: 0 };
  }

  const startedAt = Date.now();
  return withStorageSpan(
    "storage.upload_outputs",
    {
      "ctm.task.id": taskId,
      "ctm.storage.connection.id": conn.id,
      "ctm.storage.type": conn.type,
      "ctm.storage.bucket": conn.bucket,
      "ctm.storage.direction": "upload",
    },
    async (span) => {
      const previous = await loadRemoteManifest(prisma, taskId);
      const version = await nextOutputVersion(prisma, taskId, title, previous);
      const prefix = previous?.pending && previous.connectionId === conn.id && (previous.version ?? version) === version
        ? previous.prefix
        : renderOutputPrefix(output.prefix, { taskId, title, now: new Date(), version }, conn.defaultPrefix);
      const versionManifest = buildVersionManifest({ version, files: files.map((f) => f.relPath), existing: await readManifestText(outputDir) });
      // manifest.json is kept in Files when that copy of the version has anything else in it.
      const savedLocally = files.some((f) => keepOutputLocally(output.mode, f.relPath, f.size));
      if (versionManifest !== null) {
        const content = Buffer.from(versionManifest);
        const entry: LocalOutputFile = { relPath: "manifest.json", absPath: "", size: content.length, content };
        const own = files.findIndex((f) => f.relPath === "manifest.json");
        if (own === -1) files.push(entry);
        else files[own] = entry;
      }
      const client = s3ClientFor(conn);
      const manifestFiles: RemoteOutputFile[] = [];
      let bytes = 0;

      for (const file of files) {
        const key = `${prefix}${file.relPath}`;
        const contentType = contentTypeFor(file.relPath);
        let attempt = 0;
        for (;;) {
          try {
            const upload = new Upload({
              client,
              params: { Bucket: conn.bucket, Key: key, Body: file.content ?? fs.createReadStream(file.absPath), ContentType: contentType },
            });
            await upload.done();
            break;
          } catch (err) {
            if (isTransientStorageError(err) && attempt < MAX_TRANSFER_ATTEMPTS) {
              attempt++;
              await sleep(retryDelayMs(attempt));
              continue;
            }
            return { ok: false, error: `Failed to upload "${file.relPath}" to bucket "${conn.bucket}": ${errorMessage(err)}` };
          }
        }

        let head;
        try {
          head = await client.send(new HeadObjectCommand({ Bucket: conn.bucket, Key: key }));
        } catch (err) {
          return { ok: false, error: `Could not verify upload of "${file.relPath}": ${errorMessage(err)}` };
        }
        if ((head.ContentLength ?? -1) !== file.size) {
          return {
            ok: false,
            error: `Upload verification failed for "${file.relPath}": expected ${formatBytes(file.size)}, bucket has ${formatBytes(head.ContentLength ?? 0)}.`,
          };
        }

        bytes += file.size;
        manifestFiles.push({
          path: file.relPath,
          key,
          size: file.size,
          etag: head.ETag ? stripEtag(head.ETag) : null,
          contentType,
          local: savedLocally && keepOutputLocally(output.mode, file.relPath, file.size),
        });
        await log(`Uploaded ${file.relPath} (${formatBytes(file.size)})`, "info");
      }

      const manifest: RemoteOutputManifest = {
        connectionId: conn.id,
        connectionName: conn.name,
        bucket: conn.bucket,
        prefix,
        uploadedAt: new Date().toISOString(),
        files: manifestFiles,
        version,
        ...(partial ? { pending: true } : {}),
      };
      await prisma.task.update({ where: { id: taskId }, data: { remoteOutputs: JSON.stringify(manifest) } });
      span.setAttribute("ctm.storage.files", manifestFiles.length);
      span.setAttribute("ctm.storage.bytes", bytes);
      return { ok: true, manifest, bytes, durationMs: Date.now() - startedAt };
    },
  );
}

// Re-exported so the worker (and anything else) can import both the storage I/O and the
// "save output/ into the Files section" step from one module. Implementation lives in
// task-files-runtime.ts, which needs storage.ts's helpers but not the AWS SDK.
export { saveOutputDirToFiles } from "./task-files-runtime";
