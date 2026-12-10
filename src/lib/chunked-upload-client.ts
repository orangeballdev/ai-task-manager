// Browser half of the chunked upload store (/api/uploads, src/lib/local-uploads.ts): used by
// the task form's Files area (TaskFilesField), the Files browser and Agent tools uploads (AgentToolFileDialogs).
import type { LocalInputFile } from "./storage";

/** First chunk size; under the app's own 10 MB request buffer. */
const START_CHUNK_BYTES = 8 * 1024 * 1024;
/** Smallest we'll go when a reverse proxy keeps refusing (ingress-nginx/nginx default to 1 MB). */
const MIN_CHUNK_BYTES = 256 * 1024;
/**
 * How long one chunk may take. fetch() has no timeout of its own, so a connection that
 * drops silently (Wi-Fi blip, sleep) would otherwise stall the upload forever.
 */
const CHUNK_TIMEOUT_MS = 2 * 60 * 1000;
/** Consecutive failures (timeouts, network errors, 5xx) before giving up; reset by any chunk that lands. */
const MAX_ATTEMPTS = 6;
/** Backoff before retry n (1-based): 1s, 2s, 4s, … capped at 15s. */
export function retryDelayMs(attempt: number): number {
  return Math.min(15_000, 1000 * 2 ** (attempt - 1));
}

export async function uploadErrorOf(res: Response): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  return data?.error ?? `HTTP ${res.status}`;
}

export interface ChunkedUploadOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  chunkTimeoutMs?: number;
}

class RetryableError extends Error {}

/**
 * Uploads `file` as `name` in chunks and returns the finished upload. A reverse proxy in front
 * of the app may cap request bodies below our chunk size and answer 413: the chunk is halved
 * and resent from the same offset until it fits. A chunk that times out, hits a network error
 * or a 5xx is retried with backoff (a timeout also halves the chunk, for slow links), after
 * asking the server how many bytes it already has — so a chunk that landed but whose answer
 * was lost isn't sent twice. A failed upload is deleted.
 */
export async function uploadInChunks(
  file: Blob,
  name: string,
  onProgress: (sent: number, total: number) => void,
  opts: ChunkedUploadOptions = {},
): Promise<LocalInputFile> {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = opts.chunkTimeoutMs ?? CHUNK_TIMEOUT_MS;

  const start = await doFetch("/api/uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, size: file.size }),
  });
  if (!start.ok) throw new Error(await uploadErrorOf(start));
  const created = (await start.json()) as LocalInputFile;
  const url = `/api/uploads/${created.id}`;

  /** The server's byte count, or null when it can't be reached (retry later). */
  const receivedOnServer = async (): Promise<number | null> => {
    try {
      const res = await doFetch(url, { signal: AbortSignal.timeout(30_000) });
      if (res.status === 404) throw new Error("the upload disappeared from the server");
      if (!res.ok) return null;
      return ((await res.json()) as { received: number }).received;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("the upload disappeared")) throw err;
      return null;
    }
  };

  try {
    let chunkBytes = START_CHUNK_BYTES;
    let offset = 0;
    let failures = 0;
    let lastError = "";
    while (offset < file.size) {
      const chunk = file.slice(offset, offset + chunkBytes);
      try {
        let res: Response;
        try {
          res = await doFetch(`${url}?offset=${offset}`, { method: "PUT", body: chunk, signal: AbortSignal.timeout(timeoutMs) });
        } catch (err) {
          const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
          if (timedOut) chunkBytes = Math.max(MIN_CHUNK_BYTES, Math.floor(chunkBytes / 2));
          throw new RetryableError(timedOut ? "a chunk timed out" : "the connection to the server failed");
        }
        if (res.status === 413 && chunkBytes > MIN_CHUNK_BYTES) {
          chunkBytes = Math.max(MIN_CHUNK_BYTES, Math.floor(chunkBytes / 2));
          continue;
        }
        if (res.status === 409 || res.status >= 500) throw new RetryableError(await uploadErrorOf(res));
        if (!res.ok) throw new Error(res.status === 413 ? "the server or a proxy in front of it refused even 256 KB requests" : await uploadErrorOf(res));
        offset += chunk.size;
        failures = 0;
        onProgress(offset, file.size);
      } catch (err) {
        if (!(err instanceof RetryableError)) throw err;
        lastError = err.message;
        failures++;
        if (failures >= MAX_ATTEMPTS) throw new Error(`Upload failed after ${MAX_ATTEMPTS} attempts: ${lastError}`);
        await sleep(retryDelayMs(failures));
        // Resume from what the server actually has (the lost chunk may have landed).
        const received = await receivedOnServer();
        if (received !== null) {
          offset = received;
          onProgress(offset, file.size);
        }
      }
    }
  } catch (err) {
    void doFetch(url, { method: "DELETE" }).catch(() => {});
    throw err;
  }
  return created;
}
