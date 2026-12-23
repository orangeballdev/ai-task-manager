import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { mockClient } from "aws-sdk-client-mock";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  listStorageObjects,
  presignDownloadUrl,
  s3ClientFor,
  stageStorageInputs,
  testStorageConnection,
  uploadStorageOutputs,
  type Conn,
} from "../storage-runtime";
import { appendUploadChunk, createUpload, deleteUpload } from "../local-uploads";

function conn(overrides: Partial<Conn> = {}): Conn {
  return {
    id: "conn1",
    name: "Media",
    type: "s3",
    bucket: "my-bucket",
    region: "us-east-1",
    endpoint: null,
    forcePathStyle: false,
    credentialSource: "keys",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "SECRETEXAMPLE",
    defaultPrefix: null,
    writable: true,
    isEnabled: true,
    ...overrides,
  };
}

/** Minimal Prisma stand-in: one storage connection row, records task updates. */
function fakePrisma(row: Conn | null) {
  const updates: unknown[] = [];
  return {
    updates,
    file: { findMany: async () => [] },
    storageConnection: { findUnique: async () => row },
    task: { update: async (args: unknown) => { updates.push(args); return {}; } },
  };
}

const noLog = async () => {};

function s3Error(name: string, status: number): Error {
  return Object.assign(new Error(`${name} error`), { name, $metadata: { httpStatusCode: status } });
}

// ── Client configuration (no network: only the resolved config is read) ────────────────

describe("s3ClientFor", () => {
  it("Amazon S3: default endpoint for the region, virtual-hosted, stored keys", async () => {
    const client = s3ClientFor(conn({ region: "eu-west-2" }));
    assert.equal(await client.config.region(), "eu-west-2");
    assert.equal(client.config.forcePathStyle, false);
    assert.equal(client.config.isCustomEndpoint, false);
    const creds = await client.config.credentials();
    assert.equal(creds.accessKeyId, "AKIDEXAMPLE");
    assert.equal(creds.secretAccessKey, "SECRETEXAMPLE");
  });

  it("S3-compatible: custom endpoint and path-style are passed through", async () => {
    const client = s3ClientFor(conn({ endpoint: "http://minio:9000", forcePathStyle: true, region: "auto" }));
    assert.equal(client.config.isCustomEndpoint, true);
    assert.equal(client.config.forcePathStyle, true);
    assert.equal(await client.config.region(), "auto");
    const ep = await client.config.endpoint!();
    assert.equal(ep.protocol, "http:");
    assert.equal(ep.hostname, "minio");
    assert.equal(ep.port, 9000);
  });

  it("falls back to us-east-1 when the region is blank", async () => {
    assert.equal(await s3ClientFor(conn({ region: "" })).config.region(), "us-east-1");
  });

  it("refuses a keys connection with no stored keys, without echoing anything secret", () => {
    assert.throws(() => s3ClientFor(conn({ secretAccessKey: null })), /"Media" has no stored credentials/);
  });

  it("environment credentials don't use the stored keys", async () => {
    const saved = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY };
    process.env.AWS_ACCESS_KEY_ID = "ENVKEY";
    process.env.AWS_SECRET_ACCESS_KEY = "ENVSECRET";
    try {
      const client = s3ClientFor(conn({ credentialSource: "environment", accessKeyId: "IGNORED", secretAccessKey: "IGNORED" }));
      const creds = await client.config.credentials();
      assert.equal(creds.accessKeyId, "ENVKEY");
    } finally {
      if (saved.id === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = saved.id;
      if (saved.secret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = saved.secret;
    }
  });
});

describe("presignDownloadUrl", () => {
  it("signs against the custom endpoint, path-style, with the requested disposition", async () => {
    const url = new URL(await presignDownloadUrl(
      conn({ endpoint: "https://acct.r2.cloudflarestorage.com", forcePathStyle: true, region: "auto" }),
      "renders/final cut.mp4",
      { filename: "final cut.mp4", inline: true, expiresIn: 60 },
    ));
    assert.equal(url.hostname, "acct.r2.cloudflarestorage.com");
    assert.equal(decodeURIComponent(url.pathname), "/my-bucket/renders/final cut.mp4");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "60");
    assert.match(url.searchParams.get("response-content-disposition") ?? "", /^inline; filename="final%20cut\.mp4"$/);
    assert.ok(!url.toString().includes("SECRETEXAMPLE"));
  });

  it("uses a virtual-hosted AWS URL for Amazon S3", async () => {
    const url = new URL(await presignDownloadUrl(conn(), "a.txt"));
    assert.equal(url.hostname, "my-bucket.s3.us-east-1.amazonaws.com");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "300");
    assert.equal(url.searchParams.get("response-content-disposition"), "attachment");
  });
});

// ── Calls against a mocked S3 ─────────────────────────────────────────────────────────────

const s3 = mockClient(S3Client);
beforeEach(() => s3.reset());

describe("listStorageObjects", () => {
  it("returns folders and files, drops the prefix's own marker, strips ETags, pages", async () => {
    s3.on(ListObjectsV2Command).resolves({
      CommonPrefixes: [{ Prefix: "in/sub/" }],
      Contents: [
        { Key: "in/", Size: 0 },
        { Key: "in/a.mp4", Size: 10, ETag: '"abc"', LastModified: new Date("2026-01-02T03:04:05Z") },
      ],
      IsTruncated: true,
      NextContinuationToken: "tok",
    });
    const res = await listStorageObjects(conn(), { prefix: "in/", maxKeys: 5 });
    assert.deepEqual(res, {
      prefixes: ["in/sub/"],
      objects: [{ key: "in/a.mp4", size: 10, lastModified: "2026-01-02T03:04:05.000Z", etag: "abc" }],
      nextToken: "tok",
    });
    const input = s3.commandCalls(ListObjectsV2Command)[0].args[0].input;
    assert.equal(input.Bucket, "my-bucket");
    assert.equal(input.Prefix, "in/");
    assert.equal(input.Delimiter, "/");
    assert.equal(input.MaxKeys, 5);
  });
});

describe("testStorageConnection", () => {
  it("lists, writes and deletes a probe for a writable connection", async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "projects/x", Size: 1 }] });
    s3.on(PutObjectCommand).resolves({});
    s3.on(DeleteObjectCommand).resolves({});
    const res = await testStorageConnection(conn({ defaultPrefix: "projects/" }));
    assert.equal(res.ok, true);
    assert.deepEqual(res.steps.map((s) => [s.name, s.ok]), [["List objects", true], ["Write object", true], ["Delete object", true]]);
    assert.match(res.steps[0].message, /under "projects\/"\. 1 item/);
    const putKey = s3.commandCalls(PutObjectCommand)[0].args[0].input.Key;
    assert.match(putKey ?? "", /^projects\/\.ctm-write-test-/);
    assert.equal(s3.commandCalls(DeleteObjectCommand)[0].args[0].input.Key, putKey);
  });

  it("only lists a read-only connection", async () => {
    s3.on(ListObjectsV2Command).resolves({});
    const res = await testStorageConnection(conn({ writable: false }));
    assert.equal(res.ok, true);
    assert.equal(res.steps.length, 1);
    assert.equal(s3.commandCalls(PutObjectCommand).length, 0);
  });

  it("stops at a failed list and reports the error", async () => {
    s3.on(ListObjectsV2Command).rejects(s3Error("AccessDenied", 403));
    const res = await testStorageConnection(conn());
    assert.equal(res.ok, false);
    assert.deepEqual(res.steps.map((s) => s.name), ["List objects"]);
    assert.match(res.steps[0].message, /AccessDenied/);
  });

  it("reports a failed write without throwing", async () => {
    s3.on(ListObjectsV2Command).resolves({});
    s3.on(PutObjectCommand).rejects(s3Error("AccessDenied", 403));
    const res = await testStorageConnection(conn());
    assert.equal(res.ok, false);
    assert.deepEqual(res.steps.map((s) => [s.name, s.ok]), [["List objects", true], ["Write object", false]]);
  });

  it("reports missing credentials as a configuration step", async () => {
    const res = await testStorageConnection(conn({ accessKeyId: null }));
    assert.equal(res.ok, false);
    assert.equal(res.steps[0].name, "Configure client");
    assert.equal(s3.calls().length, 0);
  });
});

describe("stageStorageInputs / uploadStorageOutputs", () => {
  let workspace: string;
  beforeEach(async () => { workspace = await fsp.mkdtemp(path.join(os.tmpdir(), "ctm-storage-test-")); });
  afterEach(async () => { await fsp.rm(workspace, { recursive: true, force: true }); });

  const body = (text: string) => Readable.from([Buffer.from(text)]) as never;

  it("downloads a prefix into input/, keeping the layout under the prefix", async () => {
    s3.on(ListObjectsV2Command).resolves({
      Contents: [
        { Key: "shoot/a.txt", Size: 5, ETag: '"e1"' },
        { Key: "shoot/day2/b.txt", Size: 3, ETag: '"e2"' },
      ],
    });
    s3.on(GetObjectCommand, { Key: "shoot/a.txt" }).resolves({ Body: body("hello") });
    s3.on(GetObjectCommand, { Key: "shoot/day2/b.txt" }).resolves({ Body: body("abc") });

    const res = await stageStorageInputs({
      prisma: fakePrisma(conn()), taskId: "t1", workspacePath: workspace,
      inputs: [{ connectionId: "conn1", prefix: "shoot/" }], isRetry: false, log: noLog,
    });
    assert.ok(res.ok, !res.ok ? res.error : "");
    assert.equal(res.bytes, 8);
    assert.equal(await fsp.readFile(path.join(workspace, "input", "a.txt"), "utf8"), "hello");
    assert.equal(await fsp.readFile(path.join(workspace, "input", "day2", "b.txt"), "utf8"), "abc");
  });

  it("downloads named keys after checking they exist, and fails clearly on a missing one", async () => {
    s3.on(HeadObjectCommand, { Key: "clips/x.txt" }).resolves({ ContentLength: 2, ETag: '"x"' });
    s3.on(HeadObjectCommand, { Key: "clips/missing.txt" }).rejects(s3Error("NotFound", 404));
    s3.on(GetObjectCommand).resolves({ Body: body("hi") });

    const ok = await stageStorageInputs({
      prisma: fakePrisma(conn()), taskId: "t1", workspacePath: workspace,
      inputs: [{ connectionId: "conn1", keys: ["clips/x.txt"] }], isRetry: false, log: noLog,
    });
    assert.ok(ok.ok);
    assert.equal(await fsp.readFile(path.join(workspace, "input", "x.txt"), "utf8"), "hi");

    const missing = await stageStorageInputs({
      prisma: fakePrisma(conn()), taskId: "t1", workspacePath: workspace,
      inputs: [{ connectionId: "conn1", keys: ["clips/missing.txt"] }], isRetry: false, log: noLog,
    });
    assert.deepEqual(missing, { ok: false, error: 'Object "clips/missing.txt" was not found in bucket "my-bucket".' });
  });

  it("skips unchanged files on a retry and re-downloads changed ones", async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "p/a.txt", Size: 5, ETag: '"e1"' }] });
    s3.on(GetObjectCommand).callsFake(() => ({ Body: body("hello") }));
    const run = (isRetry: boolean) => stageStorageInputs({
      prisma: fakePrisma(conn()), taskId: "t1", workspacePath: workspace,
      inputs: [{ connectionId: "conn1", prefix: "p/" }], isRetry, log: noLog,
    });
    assert.ok((await run(false)).ok);
    assert.ok((await run(true)).ok);
    assert.equal(s3.commandCalls(GetObjectCommand).length, 1, "unchanged file was not fetched again");

    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "p/a.txt", Size: 5, ETag: '"e2"' }] });
    assert.ok((await run(true)).ok);
    assert.equal(s3.commandCalls(GetObjectCommand).length, 2, "changed ETag triggers a fresh download");
  });

  it("retries a transient download error", async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: "p/a.txt", Size: 2 }] });
    s3.on(GetObjectCommand)
      .rejectsOnce(s3Error("SlowDown", 503))
      .resolves({ Body: body("ok") });
    const res = await stageStorageInputs({
      prisma: fakePrisma(conn()), taskId: "t1", workspacePath: workspace,
      inputs: [{ connectionId: "conn1", prefix: "p/" }], isRetry: false, log: noLog,
    });
    assert.ok(res.ok);
    assert.equal(s3.commandCalls(GetObjectCommand).length, 2);
  });

  it("fails on an unknown connection", async () => {
    const res = await stageStorageInputs({
      prisma: fakePrisma(null), taskId: "t1", workspacePath: workspace,
      inputs: [{ connectionId: "gone", prefix: "p/" }], isRetry: false, log: noLog,
    });
    assert.deepEqual(res, { ok: false, error: 'Storage connection "gone" was not found.' });
  });

  it("copies uploaded files into input/ and refuses missing or incomplete ones", async () => {
    const prev = process.env.ATTACHMENTS_PATH;
    process.env.ATTACHMENTS_PATH = path.join(workspace, "attachments");
    try {
      const up = await createUpload("clip.mp4", 5);
      assert.ok(up.ok);
      const input = { local: [{ id: up.value.id, name: "clip.mp4", size: 5 }] };
      const stage = () => stageStorageInputs({ prisma: fakePrisma(null), taskId: "t1", workspacePath: path.join(workspace, "ws"), inputs: [input], isRetry: false, log: noLog });

      const partial = await stage();
      assert.ok(!partial.ok && /incomplete/.test(partial.error));

      assert.ok((await appendUploadChunk(up.value.id, 0, Buffer.from("hello"))).ok);
      const res = await stage();
      assert.ok(res.ok, !res.ok ? res.error : "");
      assert.equal(await fsp.readFile(path.join(workspace, "ws", "input", "clip.mp4"), "utf8"), "hello");
      assert.deepEqual(res.files, [{ path: path.join("input", "clip.mp4"), size: 5 }]);

      await deleteUpload(up.value.id);
      const gone = await stage();
      assert.ok(!gone.ok && /not found/.test(gone.error));
    } finally {
      if (prev === undefined) delete process.env.ATTACHMENTS_PATH; else process.env.ATTACHMENTS_PATH = prev;
    }
  });

  async function writeOutput(rel: string, text: string) {
    const p = path.join(workspace, "output", ...rel.split("/"));
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, text);
  }

  /** The generated manifest.json: its size in the bucket is whatever was uploaded. */
  function headManifest(key: string) {
    s3.on(HeadObjectCommand, { Key: key }).callsFake(async () => {
      const put = s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input).filter((i) => i.Key === key).pop();
      return { ContentLength: (put?.Body as Buffer).length, ETag: '"mf"' };
    });
  }

  it("uploads output/ under the prefix, verifies sizes and saves the manifest", async () => {
    await writeOutput("final.mp4", "12345");
    await writeOutput("captions/en.srt", "ab");
    await writeOutput(".hidden", "skip me");
    s3.on(PutObjectCommand).resolves({ ETag: '"put"' });
    s3.on(HeadObjectCommand, { Key: "out/v1/final.mp4" }).resolves({ ContentLength: 5, ETag: '"m1"' });
    s3.on(HeadObjectCommand, { Key: "out/v1/captions/en.srt" }).resolves({ ContentLength: 2, ETag: '"m2"' });
    headManifest("out/v1/manifest.json");

    const prisma = fakePrisma(conn());
    const res = await uploadStorageOutputs({
      prisma, taskId: "t1", title: "Cut", workspacePath: workspace,
      output: { mode: "remote", connectionId: "conn1", prefix: "out/" }, log: noLog,
    });
    assert.ok(res.ok, !res.ok ? res.error : "");
    assert.equal(res.manifest.files.filter((f) => f.path !== "manifest.json").reduce((n, f) => n + f.size, 0), 7);
    assert.deepEqual(
      res.manifest.files.filter((f) => f.path !== "manifest.json").map((f) => [f.path, f.key, f.etag, f.contentType]).sort(),
      [["captions/en.srt", "out/v1/captions/en.srt", "m2", res.manifest.files.find((f) => f.path === "captions/en.srt")!.contentType],
       ["final.mp4", "out/v1/final.mp4", "m1", "video/mp4"]],
    );
    const putKeys = s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key).sort();
    assert.deepEqual(putKeys, ["out/v1/captions/en.srt", "out/v1/final.mp4", "out/v1/manifest.json"], "dotfiles are not uploaded");
    assert.equal(prisma.updates.length, 1);
    const saved = JSON.parse((prisma.updates[0] as { data: { remoteOutputs: string } }).data.remoteOutputs);
    assert.equal(saved.bucket, "my-bucket");
    assert.equal(saved.prefix, "out/v1/");
    assert.equal(saved.version, 1);
  });

  it("marks an unfinished run's upload pending, and the next upload reuses that prefix", async () => {
    await writeOutput("guide.html", "12345");
    s3.on(PutObjectCommand).resolves({ ETag: '"put"' });
    s3.on(HeadObjectCommand).resolves({ ContentLength: 5, ETag: '"m"' });
    headManifest("first/v1/manifest.json");

    // The cancelled run: manifest saved as pending.
    const first = fakePrisma(conn());
    const partial = await uploadStorageOutputs({
      prisma: first, taskId: "t1", title: "Cut", workspacePath: workspace,
      output: { mode: "remote", connectionId: "conn1", prefix: "first/" }, log: noLog, partial: true,
    });
    assert.ok(partial.ok, !partial.ok ? partial.error : "");
    assert.equal(partial.manifest.pending, true);

    // The resumed run renders a different prefix (e.g. a new {date}) but reuses the pending one.
    const pendingManifest = (first.updates[0] as { data: { remoteOutputs: string } }).data.remoteOutputs;
    const secondUpdates: unknown[] = [];
    const second = {
      file: { findMany: async () => [] },
      storageConnection: { findUnique: async () => conn() },
      task: {
        update: async (args: unknown) => { secondUpdates.push(args); return {}; },
        findUnique: async () => ({ remoteOutputs: pendingManifest }),
      },
    };
    s3.resetHistory();
    const final = await uploadStorageOutputs({
      prisma: second, taskId: "t1", title: "Cut", workspacePath: workspace,
      output: { mode: "remote", connectionId: "conn1", prefix: "second/" }, log: noLog,
    });
    assert.ok(final.ok, !final.ok ? final.error : "");
    assert.equal(final.manifest.prefix, "first/v1/");
    assert.equal(final.manifest.pending, undefined);
    assert.deepEqual(s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key), ["first/v1/guide.html", "first/v1/manifest.json"]);
  });

  it("fails when the bucket's size doesn't match what was uploaded", async () => {
    await writeOutput("a.txt", "12345");
    s3.on(PutObjectCommand).resolves({});
    s3.on(HeadObjectCommand).resolves({ ContentLength: 4 });
    const res = await uploadStorageOutputs({
      prisma: fakePrisma(conn()), taskId: "t1", title: "T", workspacePath: workspace,
      output: { mode: "remote", connectionId: "conn1", prefix: "o/" }, log: noLog,
    });
    assert.equal(res.ok, false);
    assert.match(!res.ok ? res.error : "", /Upload verification failed for "a\.txt"/);
  });

  it("refuses read-only or disabled connections and does nothing for local outputs", async () => {
    await writeOutput("a.txt", "x");
    const base = { taskId: "t1", title: "T", workspacePath: workspace, log: noLog };
    const ro = await uploadStorageOutputs({ ...base, prisma: fakePrisma(conn({ writable: false })), output: { mode: "remote", connectionId: "conn1" } });
    assert.deepEqual(ro, { ok: false, error: 'Storage connection "Media" is not writable.' });
    const off = await uploadStorageOutputs({ ...base, prisma: fakePrisma(conn({ isEnabled: false })), output: { mode: "both", connectionId: "conn1" } });
    assert.deepEqual(off, { ok: false, error: 'Storage connection "Media" is disabled.' });
    const local = await uploadStorageOutputs({ ...base, prisma: fakePrisma(conn()), output: { mode: "local" } });
    assert.ok(local.ok && local.manifest.files.length === 0);
    assert.equal(s3.calls().length, 0);
    assert.ok(fs.existsSync(path.join(workspace, "output", "a.txt")));
  });
});
