// Content of the /docs/storage page, shared with the MCP get_docs tool.
// Keep it in step with src/lib/storage.ts (pure) and src/lib/storage-runtime.ts (I/O).
import { absoluteLinks, mdDoc, mdList, mdTable } from "./markdown";

export const STORAGE_DOC = {
  title: "Storage connections",
  intro:
    "A **storage connection** is a remote bucket a task can read input files from and write its outputs to — " +
    "Amazon S3 or an S3-compatible service (Cloudflare R2, MinIO, Backblaze B2, Wasabi, …). It's the way large or " +
    "numerous files (raw footage for a video edit, a batch of documents for a research task) get into and out of a " +
    "task's workspace without attaching them one by one.",

  connectingIntro: "Add one in **Settings → Storage**:",
  connectingSteps: [
    "**Service**: **Amazon S3**, or **S3-compatible** for anything else (Cloudflare R2, MinIO, Backblaze B2, Wasabi, DigitalOcean Spaces, …). S3-compatible asks for the service's **endpoint URL** (e.g. `https://<account>.r2.cloudflarestorage.com`) and has **Path-style requests** on by default, which MinIO and most self-hosted services need.",
    "**Bucket** and **region** (`auto` for R2; for other services, whatever they document).",
    "**Credentials**: either an access key ID and secret, or \"Use the worker's environment\" to read `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_REGION` (or an instance/pod role) instead of storing a secret at all.",
    "**Writable**: off makes it an input-only connection (reports read-only to tasks that try to use it as an output).",
    "**Default prefix**: prepended to every output prefix that doesn't set its own.",
  ],
  connectingTest:
    "**Test connection** lists the bucket and, if writable, does a harmless put+delete, so you catch a typo or a " +
    "permissions problem before any task depends on it.",
  connectingDisable:
    "Turning **Enabled** off takes a connection out of rotation immediately: no task may pick it for a new input or " +
    "output, though tasks that already staged files from it keep running.",

  usingIntro:
    "Whether a workload offers storage at all depends on the workload (Settings → Plugins lists which do — " +
    "**Video** and **General** read and write storage; **Coding** and **Design** don't). On the new-task form, " +
    "files from your computer go in the **Files** area under the description (drop or paste them on the description, " +
    "or use **Attach files** → **From computer**; any type and size), and **Attach files** → **From remote storage** " +
    "picks objects from a connection, either specific object keys or a prefix, meaning everything under it (that choice " +
    "only appears once an enabled connection exists). A task can use both. **Output Destination** picks **Local** or **Remote**, and for Remote a " +
    "writable connection and an optional prefix; it only appears once an enabled, writable connection exists " +
    "(without one, outputs are saved locally). (The API also accepts a `both` output mode.)",
  usingStaging:
    "Before the agent runs, every input is downloaded into `input/` in the task's workspace, named by its key " +
    "relative to the prefix (or just its file name, for individually picked keys). Uploaded files are copied " +
    "there under their own names; uploads are sent in chunks, so large footage works. The agent never sees a bucket " +
    "name, a credential or a presigned URL — it only ever sees local files.",
  usingOutput:
    "After a successful run, everything in `output/` is uploaded per the output mode. **Local** keeps it only in " +
    "the task's Files section (the default, and the only option for workloads that produce files but declare no " +
    "storage output). **Remote** uploads it and keeps only small sidecar files (transcripts, subtitles, thumbnails, " +
    "notes — never the large media itself) in Files too, so you always have something to glance at without " +
    "touching the bucket. The API's `both` mode keeps everything locally as well as uploading it. " +
    "An MCP client can download outputs from either place with `get_download_url`, which returns a one-hour presigned " +
    "URL for remote files and a signed link for local ones.",
  usingResume:
    "A retried run skips re-downloading an input whose size (and ETag, where both sides know it) hasn't changed, " +
    "so a long-running task picking up after a rate-limit pause doesn't restage gigabytes of footage it already has.",

  prefixesIntro:
    "An output prefix can use placeholders, expanded when the task finishes:",
  prefixesHead: ["Placeholder", "Expands to"],
  prefixes: [
    ["`{taskId}`", "The task's id."],
    ["`{date}`", "The date the output was uploaded, `YYYY-MM-DD`."],
    ["`{slug}`", "The task's title, lowercased and turned into a URL-safe slug."],
    ["`{version}`", "The version of the output: `v1`, `v2`, …"],
  ],
  prefixesDefault:
    "An empty prefix becomes `{date}/{slug}-{taskId}/` under the connection's default prefix, so uploads from " +
    "different tasks never collide and sort naturally by date in the bucket. Each version of a task's output is " +
    "uploaded as a complete set into its own folder (`v1/`, `v2/`, …) at the end of the prefix, unless the prefix " +
    "places `{version}` itself. The numbers match the version folders in [Files](/docs/files).",

  securityIntro:
    "Credentials are stored in the app's own database, like any other connection secret: the API never returns the " +
    "secret key (a mask stands in for it, and posting the mask back on an edit keeps the stored value), and only " +
    "the app and the worker ever read it in the clear.",
  securityPoints: [
    "The agent's prompt, environment and logs never contain a storage credential, bucket name pattern it could " +
      "guess at, or presigned URL with write access — it only sees files already staged on disk.",
    "MCP's `list_storage_connections` tool (and the task-creation tools) only ever return bucket/region/endpoint/" +
      "writable/enabled and which *kind* of credential is configured — never the key or secret itself.",
    "`\"environment\"` credentials never touch the database at all; they're read by the AWS SDK's own default " +
      "provider chain at request time.",
  ],

  troubleshooting: [
    "**\"Test connection\" fails.** Check the bucket name, region and (for non-AWS services) the endpoint URL and " +
      "path-style setting; most S3-compatible services need path-style requests on.",
    "**A task's inputs didn't stage.** The task log says why (missing object, access denied, disk space); storage " +
      "errors are retried automatically for throttling and transient network errors, but not for a wrong key.",
    "**Outputs never showed up in the bucket.** Confirm the connection is **Writable** and still **Enabled** — a " +
      "connection switched to read-only or disabled after the task started fails the upload rather than silently " +
      "falling back to local-only.",
  ],
};

export function storageDocsMarkdown(origin: string): string {
  const d = STORAGE_DOC;
  return absoluteLinks(
    mdDoc(
      `# ${d.title}`,
      d.intro,
      "## Connecting a bucket",
      d.connectingIntro,
      mdList(d.connectingSteps),
      d.connectingTest,
      d.connectingDisable,
      "## Using storage on a task",
      d.usingIntro,
      d.usingStaging,
      d.usingOutput,
      d.usingResume,
      "## Prefixes and placeholders",
      d.prefixesIntro,
      mdTable(d.prefixesHead, d.prefixes),
      d.prefixesDefault,
      "## Security",
      d.securityIntro,
      mdList(d.securityPoints),
      "## Troubleshooting",
      mdList(d.troubleshooting),
    ),
    origin,
  );
}
