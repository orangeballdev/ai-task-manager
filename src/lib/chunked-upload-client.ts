// Browser half of the chunked upload store (/api/uploads, src/lib/local-uploads.ts): used by
// the task form's Files area (TaskFilesField) and the Library manager (Files → Agent tools).
import type { LocalInputFile } from "./storage";

/** First chunk size; under the app's own 10 MB request buffer. */
const START_CHUNK_BYTES = 8 * 1024 * 1024;
/** Smallest we'll go when a reverse proxy keeps refusing (ingress-nginx/nginx default to 1 MB). */
const MIN_CHUNK_BYTES = 256 * 1024;

export async function uploadErrorOf(res: Response): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  return data?.error ?? `HTTP ${res.status}`;
}

/**
 * Uploads `file` as `name` in chunks and returns the finished upload. A reverse proxy in front
 * of the app may cap request bodies below our chunk size and answer 413: the chunk is halved
 * and resent from the same offset until it fits. A failed upload is deleted.
 */
export async function uploadInChunks(
  file: File,
  name: string,
  onProgress: (sent: number, total: number) => void,
): Promise<LocalInputFile> {
  const start = await fetch("/api/uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, size: file.size }),
  });
  if (!start.ok) throw new Error(await uploadErrorOf(start));
  const created = (await start.json()) as LocalInputFile;
  try {
    let chunkBytes = START_CHUNK_BYTES;
    let offset = 0;
    while (offset < file.size) {
      const chunk = file.slice(offset, offset + chunkBytes);
      const res = await fetch(`/api/uploads/${created.id}?offset=${offset}`, { method: "PUT", body: chunk });
      if (res.status === 413 && chunkBytes > MIN_CHUNK_BYTES) {
        chunkBytes = Math.max(MIN_CHUNK_BYTES, Math.floor(chunkBytes / 2));
        continue;
      }
      if (!res.ok) throw new Error(res.status === 413 ? "the server or a proxy in front of it refused even 256 KB requests" : await uploadErrorOf(res));
      offset += chunk.size;
      onProgress(offset, file.size);
    }
  } catch (err) {
    void fetch(`/api/uploads/${created.id}`, { method: "DELETE" });
    throw err;
  }
  return created;
}
