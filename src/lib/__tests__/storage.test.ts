import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isLocalInput,
  safeUploadName,
  selectOrphanUploads,
  uploadIdsIn,
  checkDiskSpace,
  inputRelativePath,
  isTransientStorageError,
  keepOutputLocally,
  maskStorageConnection,
  normalizePrefix,
  parseRemoteOutputs,
  parseStorageConnectionInput,
  parseStorageSpec,
  publicStorageConnection,
  renderOutputPrefix,
  s3FlavorOf,
  shouldDownloadInput,
  STORAGE_SECRET_MASK,
} from "../storage";

describe("parseStorageSpec — uploaded files", () => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  it("accepts a local entry next to bucket entries", () => {
    const r = parseStorageSpec({ inputs: [{ local: [{ id, name: "clip.mp4", size: 10 }] }, { connectionId: "c1", prefix: "raw" }] });
    assert.ok(r.ok);
    assert.deepEqual(r.value.inputs[0], { local: [{ id, name: "clip.mp4", size: 10 }] });
    assert.ok(isLocalInput(r.value.inputs[0]) && !isLocalInput(r.value.inputs[1]));
  });
  it("rejects bad ids, unsafe names and duplicates", () => {
    const bad = (local: unknown) => { const r = parseStorageSpec({ inputs: [{ local }] }); return !r.ok && r.field; };
    assert.equal(bad([]), "storageInputs[0].local");
    assert.equal(bad([{ id: "../x", name: "a", size: 1 }]), "storageInputs[0].local[0].id");
    assert.equal(bad([{ id, name: "../etc/passwd", size: 1 }]), "storageInputs[0].local[0].name");
    assert.equal(bad([{ id, name: ".hidden", size: 1 }]), "storageInputs[0].local[0].name");
    assert.equal(bad([{ id, name: "a.mp4", size: 1 }, { id, name: "a.mp4", size: 2 }]), "storageInputs[0].local[1].name");
    assert.equal(bad([{ id, name: "a.mp4", size: -1 }]), "storageInputs[0].local[0].size");
  });
  it("uploadIdsIn reads upload ids from stored storageInputs, leniently", () => {
    const other = "223e4567-e89b-42d3-a456-426614174000";
    const stored = JSON.stringify([{ connectionId: "c1", prefix: "raw/" }, { local: [{ id, name: "a.mp4", size: 1 }, { id: other, name: "b.mp4", size: 2 }, { id: "nope" }] }]);
    assert.deepEqual(uploadIdsIn(stored), [id, other]);
    assert.deepEqual(uploadIdsIn(null), []);
    assert.deepEqual(uploadIdsIn("{bad"), []);
    assert.deepEqual(uploadIdsIn('{"local":[]}'), []);
  });
  it("selectOrphanUploads keeps referenced, recent and foreign files", () => {
    const other = "223e4567-e89b-42d3-a456-426614174000";
    const now = 10 * 86_400_000;
    const files = [
      { name: id, mtimeMs: 0 }, // old but referenced
      { name: other, mtimeMs: 0 }, // old and unreferenced → delete
      { name: "323e4567-e89b-42d3-a456-426614174000", mtimeMs: now - 1000 }, // unreferenced but recent
      { name: "README", mtimeMs: 0 }, // not an upload
    ];
    assert.deepEqual(selectOrphanUploads(files, new Set([id]), now, 86_400_000), [other]);
  });
  it("safeUploadName keeps only a plain base name", () => {
    assert.equal(safeUploadName("C:\\clips\\take 1.mov"), "take 1.mov");
    assert.equal(safeUploadName("a/b/c.wav"), "c.wav");
    assert.equal(safeUploadName(".."), null);
    assert.equal(safeUploadName(""), null);
  });
});

describe("parseStorageSpec", () => {
  it("accepts empty input as local-only", () => {
    const r = parseStorageSpec({});
    assert.ok(r.ok);
    assert.deepEqual(r.value, { inputs: [], output: { mode: "local" } });
    assert.ok(parseStorageSpec({ inputs: "", output: null }).ok);
  });
  it("parses keys and prefixes (objects or JSON strings)", () => {
    const r = parseStorageSpec({ inputs: JSON.stringify([{ connectionId: "c", keys: ["/a/b.mp4", "a/b.mp4"] }, { connectionId: "c", prefix: "/raw" }]) });
    assert.ok(r.ok);
    assert.deepEqual(r.value.inputs, [{ connectionId: "c", keys: ["a/b.mp4"] }, { connectionId: "c", prefix: "raw/" }]);
  });
  it("names the field on errors", () => {
    const cases: [unknown, unknown, string][] = [
      [{}, undefined, "storageInputs"],
      [[{ keys: ["a"] }], undefined, "storageInputs[0].connectionId"],
      [[{ connectionId: "c" }], undefined, "storageInputs[0]"],
      [[{ connectionId: "c", keys: ["a"], prefix: "p" }], undefined, "storageInputs[0]"],
      [[{ connectionId: "c", keys: ["dir/"] }], undefined, "storageInputs[0].keys"],
      [[{ connectionId: "c", prefix: "a/../b" }], undefined, "storageInputs[0].prefix"],
      [undefined, { mode: "cloud" }, "storageOutput.mode"],
      [undefined, { mode: "remote" }, "storageOutput.connectionId"],
      [undefined, { mode: "remote", connectionId: "c", prefix: "{user}/x" }, "storageOutput.prefix"],
      ["{", undefined, "storageInputs"],
    ];
    for (const [inputs, output, field] of cases) {
      const r = parseStorageSpec({ inputs, output });
      assert.equal(r.ok, false, JSON.stringify({ inputs, output }));
      assert.equal(!r.ok && r.field, field);
    }
  });
});

describe("prefix templating", () => {
  const vars = { taskId: "abc123", title: "My Trip: Day 1!", version: 2, now: new Date("2026-11-29T10:00:00Z") };
  it("expands placeholders", () => {
    assert.equal(renderOutputPrefix("renders/{date}/{slug}-{taskId}", vars), "renders/2026-11-29/my-trip-day-1-abc123/v2/");
  });
  it("defaults under the connection's prefix", () => {
    assert.equal(renderOutputPrefix("", vars, "/videos"), "videos/2026-11-29/my-trip-day-1-abc123/v2/");
    assert.equal(renderOutputPrefix(null, vars), "2026-11-29/my-trip-day-1-abc123/v2/");
  });
  it("puts the version where the prefix says, else last", () => {
    assert.equal(renderOutputPrefix("cuts/{version}/{slug}", vars), "cuts/v2/my-trip-day-1/");
    assert.equal(renderOutputPrefix("cuts", vars), "cuts/v2/");
  });
  it("normalizes prefixes", () => {
    assert.equal(normalizePrefix(""), "");
    assert.equal(normalizePrefix("/a/b"), "a/b/");
  });
});

describe("staging decisions", () => {
  it("derives safe relative paths", () => {
    assert.equal(inputRelativePath("raw/day1/a.mp4", { connectionId: "c", prefix: "raw/" }), "day1/a.mp4");
    assert.equal(inputRelativePath("raw/day1/a.mp4", { connectionId: "c", keys: ["raw/day1/a.mp4"] }), "a.mp4");
    assert.equal(inputRelativePath("raw/", { connectionId: "c", prefix: "raw/" }), null);
    assert.equal(inputRelativePath("raw/../x", { connectionId: "c", prefix: "raw/" }), null);
  });
  it("skips already-present files only on retry with matching size/ETag", () => {
    const remote = { key: "a", size: 10, etag: '"abc"' };
    assert.equal(shouldDownloadInput(remote, null, true), true);
    assert.equal(shouldDownloadInput(remote, { size: 10, etag: "abc" }, false), true);
    assert.equal(shouldDownloadInput(remote, { size: 10, etag: "abc" }, true), false);
    assert.equal(shouldDownloadInput(remote, { size: 10 }, true), false);
    assert.equal(shouldDownloadInput(remote, { size: 9 }, true), true);
    assert.equal(shouldDownloadInput(remote, { size: 10, etag: "zzz" }, true), true);
  });
  it("checks disk space with headroom", () => {
    assert.ok(checkDiskSpace(1e9, 5e9).ok);
    const r = checkDiskSpace(4.9e9, 5e9);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.message : "", /Not enough free disk space/);
  });
  it("classifies transient errors", () => {
    assert.equal(isTransientStorageError({ $metadata: { httpStatusCode: 503 } }), true);
    assert.equal(isTransientStorageError({ name: "SlowDown" }), true);
    assert.equal(isTransientStorageError({ name: "AccessDenied", $metadata: { httpStatusCode: 403 } }), false);
  });
  it("keeps only sidecars locally for remote-only outputs", () => {
    assert.equal(keepOutputLocally("remote", "final.mp4", 1e9), false);
    assert.equal(keepOutputLocally("remote", "subtitles.srt", 2000), true);
    assert.equal(keepOutputLocally("both", "final.mp4", 1e9), true);
    assert.equal(keepOutputLocally("local", "final.mp4", 1e9), true);
  });
  it("parses the remote output manifest", () => {
    assert.equal(parseRemoteOutputs("nope"), null);
    const m = parseRemoteOutputs(JSON.stringify({ connectionId: "c", bucket: "b", prefix: "p/", uploadedAt: "x", files: [{ path: "a", key: "p/a", size: 1 }, { bad: 1 }] }));
    assert.equal(m?.files.length, 1);
  });
});

describe("connections", () => {
  it("validates, masks and preserves the secret", () => {
    const body = { name: "Media", bucket: "my-bucket", region: "auto", endpoint: "https://x.r2.cloudflarestorage.com/", accessKeyId: "AK", secretAccessKey: "SECRET" };
    const r = parseStorageConnectionInput(body);
    assert.ok(r.ok);
    assert.equal(r.value.endpoint, "https://x.r2.cloudflarestorage.com");
    const kept = parseStorageConnectionInput({ ...body, secretAccessKey: STORAGE_SECRET_MASK }, { secretAccessKey: "OLD" });
    assert.ok(kept.ok && kept.value.secretAccessKey === "OLD");
    const env = parseStorageConnectionInput({ name: "E", bucket: "bkt", credentialSource: "environment" });
    assert.ok(env.ok && env.value.accessKeyId === null && env.value.secretAccessKey === null);
    assert.equal((parseStorageConnectionInput({ ...body, bucket: "" }) as { field: string }).field, "bucket");
    assert.equal((parseStorageConnectionInput({ ...body, secretAccessKey: "" }) as { field: string }).field, "secretAccessKey");
    assert.equal((parseStorageConnectionInput({ ...body, endpoint: "ftp://x" }) as { field: string }).field, "endpoint");
    const masked = maskStorageConnection({ id: "1", secretAccessKey: "SECRET" });
    assert.equal(masked.secretAccessKey, STORAGE_SECRET_MASK);
    const pub = publicStorageConnection({ id: "1", name: "n", type: "s3", bucket: "b", region: "r", endpoint: null, defaultPrefix: null, writable: true, isEnabled: true, credentialSource: "keys" });
    assert.ok(!JSON.stringify(pub).includes("secret"));
  });
});

describe("s3FlavorOf", () => {
  it("treats no endpoint or an amazonaws.com endpoint as Amazon S3", () => {
    assert.equal(s3FlavorOf(null), "aws");
    assert.equal(s3FlavorOf(""), "aws");
    assert.equal(s3FlavorOf("https://s3.eu-west-2.amazonaws.com"), "aws");
  });
  it("treats any other endpoint as S3-compatible", () => {
    assert.equal(s3FlavorOf("https://abc.r2.cloudflarestorage.com"), "compatible");
    assert.equal(s3FlavorOf("http://minio:9000"), "compatible");
    assert.equal(s3FlavorOf("not a url"), "compatible");
  });
});
