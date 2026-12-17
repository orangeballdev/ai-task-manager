import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { appendUploadChunk, checkUploadToken, claimUpload, createUpload, deleteUpload, getUploadStatus, uploadPath } from "../local-uploads";
import { bulkUploadCurlScript, shellQuote, uploadCurlScript } from "../upload-script";

describe("local uploads", () => {
  let dir: string;
  const prev = process.env.ATTACHMENTS_PATH;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-uploads-"));
    process.env.ATTACHMENTS_PATH = dir;
  });
  after(() => {
    if (prev === undefined) delete process.env.ATTACHMENTS_PATH; else process.env.ATTACHMENTS_PATH = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("appends chunks at the expected offset only", async () => {
    const r = await createUpload("../clip.mp4", 5);
    assert.ok(r.ok);
    assert.equal(r.value.name, "clip.mp4");
    assert.equal(r.value.uploadToken, undefined, "no token unless asked");
    const id = r.value.id;
    const first = await appendUploadChunk(id, 0, new Uint8Array([1, 2, 3]));
    assert.ok(first.ok && first.value.received === 3 && !first.value.complete);
    const replay = await appendUploadChunk(id, 0, new Uint8Array([1, 2, 3]));
    assert.ok(!replay.ok && replay.status === 409);
    const tooFar = await appendUploadChunk(id, 3, new Uint8Array([4, 5, 6]));
    assert.ok(!tooFar.ok && tooFar.status === 400);
    const last = await appendUploadChunk(id, 3, new Uint8Array([4, 5]));
    assert.ok(last.ok && last.value.complete);
    assert.deepEqual([...fs.readFileSync(uploadPath(id)!)], [1, 2, 3, 4, 5]);
    assert.deepEqual(await getUploadStatus(id), { id, name: "clip.mp4", size: 5, received: 5, complete: true });
    await deleteUpload(id);
    assert.equal(await getUploadStatus(id), null);
  });

  it("claims only a finished upload, moving its bytes and removing it", async () => {
    const r = await createUpload("clip.mp4", 3);
    assert.ok(r.ok);
    const id = r.value.id;
    const dest = path.join(dir, "claimed", "out.mp4");
    await appendUploadChunk(id, 0, new Uint8Array([7, 8]));
    const early = await claimUpload(id, dest);
    assert.ok(!early.ok && early.status === 409, "refused while bytes are missing");
    assert.equal(fs.existsSync(dest), false);
    await appendUploadChunk(id, 2, new Uint8Array([9]));
    const done = await claimUpload(id, dest);
    assert.deepEqual(done, { ok: true, value: { id, name: "clip.mp4", size: 3 } });
    assert.deepEqual([...fs.readFileSync(dest)], [7, 8, 9]);
    assert.equal(await getUploadStatus(id), null, "the upload is gone");
    const again = await claimUpload(id, dest);
    assert.ok(!again.ok && again.status === 404);
  });

  it("rejects bad names and sizes", async () => {
    assert.equal((await createUpload("", 1)).ok, false);
    assert.equal((await createUpload("a.mp4", -1)).ok, false);
    const huge = await createUpload("a.mp4", 60 * 1024 ** 3);
    assert.ok(!huge.ok && huge.status === 413);
  });

  it("upload tokens work for their own upload until they expire", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const a = await createUpload("a.mp4", 1, { withToken: true, now });
    const b = await createUpload("b.mp4", 1, { withToken: true, now });
    assert.ok(a.ok && b.ok && a.value.uploadToken?.startsWith("tm_upl_"));
    assert.equal(await checkUploadToken(a.value.id, a.value.uploadToken!, now), true);
    assert.equal(await checkUploadToken(b.value.id, a.value.uploadToken!, now), false, "scoped to one upload");
    assert.equal(await checkUploadToken(a.value.id, a.value.uploadToken!, new Date("2026-01-02T00:00:01Z")), false, "expires after 24h");
    const plain = await createUpload("c.mp4", 1);
    assert.ok(plain.ok);
    assert.equal(await checkUploadToken(plain.value.id, a.value.uploadToken!, now), false);
  });
});

describe("uploadCurlScript", () => {
  it("quotes values and resumes from the server's offset", () => {
    assert.equal(shellQuote("it's"), `'it'\\''s'`);
    const script = uploadCurlScript({ uploadUrl: "https://x/api/v1/uploads/1", uploadToken: "tm_upl_abc", filePath: "my clip's.mp4", chunkBytes: 1024 });
    assert.match(script, /^FILE='my clip'\\''s\.mp4'$/m);
    assert.match(script, /^CHUNK=1024 /m);
    assert.match(script, /"received"/);
    assert.match(script, /\?offset=\$OFF/);
  });
});

describe("bulkUploadCurlScript", () => {
  it("sends each file with its own token, skipping finished ones on re-run", () => {
    const script = bulkUploadCurlScript({
      items: [
        { uploadUrl: "https://x/api/v1/uploads/1", uploadToken: "tm_upl_a", filePath: "/v/a b.mp4", size: 10 },
        { uploadUrl: "https://x/api/v1/uploads/2", uploadToken: "tm_upl_b", filePath: "/v/c.mp4", size: 0 },
      ],
      chunkBytes: 1024,
    });
    assert.match(script, /^up '\/v\/a b\.mp4' 'https:\/\/x\/api\/v1\/uploads\/1' 'tm_upl_a' 10$/m);
    assert.match(script, /^up '\/v\/c\.mp4' 'https:\/\/x\/api\/v1\/uploads\/2' 'tm_upl_b' 0$/m);
    assert.match(script, /\*HTTP404\) echo "Already in Files/);
    assert.match(script, /All 2 file\(s\) uploaded/);
  });
});
