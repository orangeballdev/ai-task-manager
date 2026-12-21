import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { retryDelayMs, uploadInChunks } from "../chunked-upload-client";

const MB = 1024 * 1024;

type PutBehaviour = "ok" | "hang" | "lose-response" | "500" | "413" | "network";

/** In-memory stand-in for /api/uploads: `plan` decides what each successive PUT does (then "ok"). */
function fakeServer(size: number, plan: PutBehaviour[]) {
  let received = 0;
  let deleted = false;
  let puts = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/uploads" && method === "POST") return json({ id: "u1", name: "f", size });
    if (method === "DELETE") { deleted = true; return json({ ok: true }); }
    if (method === "GET") return json({ id: "u1", received, size, complete: received === size });
    // PUT
    const behaviour = plan[puts++] ?? "ok";
    const offset = Number(new URL(url, "http://x").searchParams.get("offset"));
    const body = init!.body as Blob;
    if (behaviour === "hang") {
      return new Promise<Response>((_, reject) => {
        // AbortSignal.timeout() doesn't keep Node running; a real pending request would.
        const keepAlive = setInterval(() => {}, 1000);
        init!.signal!.addEventListener("abort", () => { clearInterval(keepAlive); reject(init!.signal!.reason); });
      });
    }
    if (behaviour === "network") throw new TypeError("fetch failed");
    if (behaviour === "500") return json({ error: "boom" }, 500);
    if (behaviour === "413") return json({ error: "too big" }, 413);
    if (offset !== received) return json({ error: `Expected offset ${received}.` }, 409);
    received += body.size;
    if (behaviour === "lose-response") throw new TypeError("fetch failed");
    return json({ received });
  }) as typeof fetch;
  return { fetchImpl, state: () => ({ received, deleted, puts }) };
}

const noSleep = async () => {};

describe("uploadInChunks", () => {
  it("uploads in 8 MB chunks", async () => {
    const size = 20 * MB;
    const s = fakeServer(size, []);
    await uploadInChunks(new Blob([new Uint8Array(size)]), "f", () => {}, { fetch: s.fetchImpl, sleep: noSleep });
    assert.equal(s.state().received, size);
    assert.equal(s.state().puts, 3);
  });

  it("retries a chunk that hangs, with a smaller chunk", async () => {
    const size = 20 * MB;
    const s = fakeServer(size, ["ok", "hang"]);
    await uploadInChunks(new Blob([new Uint8Array(size)]), "f", () => {}, { fetch: s.fetchImpl, sleep: noSleep, chunkTimeoutMs: 20 });
    assert.equal(s.state().received, size);
    assert.equal(s.state().deleted, false);
  });

  it("doesn't resend a chunk whose response was lost", async () => {
    const size = 16 * MB;
    const s = fakeServer(size, ["lose-response"]);
    const progress: number[] = [];
    await uploadInChunks(new Blob([new Uint8Array(size)]), "f", (sent) => progress.push(sent), { fetch: s.fetchImpl, sleep: noSleep });
    assert.equal(s.state().received, size);
    assert.equal(s.state().puts, 2);
    assert.deepEqual(progress, [8 * MB, 16 * MB]);
  });

  it("retries 5xx and network errors, and still halves on 413", async () => {
    const size = 10 * MB;
    const s = fakeServer(size, ["500", "network", "413"]);
    await uploadInChunks(new Blob([new Uint8Array(size)]), "f", () => {}, { fetch: s.fetchImpl, sleep: noSleep });
    assert.equal(s.state().received, size);
  });

  it("gives up after repeated failures and deletes the upload", async () => {
    const size = 10 * MB;
    const s = fakeServer(size, Array(20).fill("500"));
    await assert.rejects(
      uploadInChunks(new Blob([new Uint8Array(size)]), "f", () => {}, { fetch: s.fetchImpl, sleep: noSleep }),
      /Upload failed after 6 attempts: boom/,
    );
    assert.equal(s.state().deleted, true);
  });

  it("backs off exponentially, capped", () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6].map(retryDelayMs), [1000, 2000, 4000, 8000, 15000, 15000]);
  });
});
