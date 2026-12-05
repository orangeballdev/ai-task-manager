// Agent tool requests and agent packages: the pure half.
//
// An agent that needs a tool the worker doesn't have doesn't install it itself and doesn't
// work around it. It writes `.tool-requests.json` at the workspace root and ends its turn:
//
//   [{ "component": "tts", "reason": "…" },              a plugin download (Settings → Plugins)
//    { "pip": "kokoro-onnx==0.6.1", "reason": "…" },      a Python package
//    { "npm": "sharp@0.33.5", "reason": "…" },            an npm package (its CLIs go on PATH)
//    { "file": "https://…/model.onnx", "name": "model.onnx", "reason": "…" }]   a model/data file
//
// The worker parks the task in `awaiting_approval` with the request on `Task.toolRequest`
// (ToolRequestState). Approving writes the downloads to the desired state — components to the
// `plugin_components` Setting as if clicked in Settings → Plugins, everything else to the
// `agent_packages` Setting below — and the workers install them into the tools dir (Files →
// Agent tools), where every later task reuses them. Once every item is installed the worker
// re-queues the task (retryCount bumped, same workspace) and tells the agent what it now has.
// Denying re-queues it at once, telling the agent to carry on without. A failed download
// doesn't wait for the user either: the task is re-queued with the error, and the agent checks
// its request for a typo, asks for a corrected or alternative download, or carries on without
// (after MAX_TOOL_REQUEST_FAILURES failed requests in a row it's told to stop asking).
//
// Nothing here runs as root: pip installs into a venv in the tools dir, npm into a prefix
// there, files are downloaded there. System packages (apt) are deliberately not offered.
import type { PluginComponent } from "../plugins/types";

export const AGENT_PACKAGES_SETTING = "agent_packages";
export const TOOL_REQUESTS_FILE = ".tool-requests.json";
export const TOOL_REQUESTS_PROCESSED_FILE = ".tool-requests.processed.json";
/** Heartbeat status keys for agent packages, next to the component ids. */
export const PACKAGE_STATUS_PREFIX = "pkg:";
const MAX_ITEMS = 10;
const MAX_REASON = 500;
/** After this many failed requests in a row, the agent is told to stop asking and finish without. */
export const MAX_TOOL_REQUEST_FAILURES = 3;

export type AgentPackageKind = "pip" | "npm" | "file";

/** One package/file the user approved (the `agent_packages` Setting, keyed by packageId()). */
export interface DesiredAgentPackage {
  kind: AgentPackageKind;
  /** pip/npm: the spec passed to the installer; file: the https URL. */
  spec: string;
  /** pip/npm: the package name; file: the file name in the downloads folder. */
  name: string;
  reason?: string;
  taskId?: string;
  requestedAt: string;
}

export type DesiredAgentPackages = Record<string, DesiredAgentPackage>;

export type ToolRequestItem =
  | { kind: "component"; id: string; label: string; reason: string }
  | { kind: AgentPackageKind; spec: string; name: string; reason: string };

export type ToolRequestStatus =
  /** Waiting for the user to decide. */
  | "pending"
  /** Approved; the workers are downloading. */
  | "installing"
  /** Everything is installed and the task is queued again. */
  | "installed"
  /** The user said no; the task carries on without. */
  | "denied"
  /** A download failed; the task went back to the agent to fix the request or carry on without. */
  | "failed";

/** `Task.toolRequest`. */
export interface ToolRequestState {
  items: ToolRequestItem[];
  status: ToolRequestStatus;
  requestedAt: string;
  decidedAt?: string;
  /** The user's note with the decision, passed on to the agent. */
  note?: string;
  error?: string;
  /** "failed": indexes into `items` of the ones that didn't install (the rest did). */
  failedItems?: number[];
  /** Failed requests in a row for this task, this one included, so the agent can't loop forever. */
  failedAttempts?: number;
  /** Set once the resumed run has been told the outcome, so it's only said once. */
  resumedAt?: string;
}

// ── Validation ───────────────────────────────────────────────────────────────────────────

const PIP_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const PIP_SPEC = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\[[A-Za-z0-9,._-]+\])?((?:===?|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+!_-]+(?:,(?:===?|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+!_-]+)*)?$/;
const NPM_SPEC = /^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:@([A-Za-z0-9.^~<>=*|+_-]+))?$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/;

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/** A pip requirement: name, optional extras and version constraints. No URLs, paths or flags. */
export function checkPipSpec(raw: unknown): Checked<{ spec: string; name: string }> {
  const spec = typeof raw === "string" ? raw.replace(/\s+/g, "") : "";
  const m = PIP_SPEC.exec(spec);
  if (!m || !PIP_NAME.test(m[1])) return { ok: false, error: `'${String(raw)}' isn't a pip package spec like "name" or "name==1.2.3".` };
  return { ok: true, value: { spec, name: m[1].toLowerCase().replace(/[._]+/g, "-") } };
}

/** An npm package with an optional version/range/tag. No URLs, git or file specs. */
export function checkNpmSpec(raw: unknown): Checked<{ spec: string; name: string }> {
  const spec = typeof raw === "string" ? raw.trim() : "";
  const m = NPM_SPEC.exec(spec);
  if (!m || spec.length > 214) return { ok: false, error: `'${String(raw)}' isn't an npm package spec like "name" or "name@1.2.3".` };
  return { ok: true, value: { spec, name: m[1] } };
}

/** An https download and the plain file name it's saved under (from the URL when not given). */
export function checkFileRequest(url: unknown, name: unknown): Checked<{ spec: string; name: string }> {
  let parsed: URL;
  try {
    parsed = new URL(String(url ?? ""));
  } catch {
    return { ok: false, error: `'${String(url)}' isn't a URL.` };
  }
  if (parsed.protocol !== "https:") return { ok: false, error: "File downloads must be https URLs." };
  if (parsed.username || parsed.password) return { ok: false, error: "File URLs can't carry credentials." };
  const fromUrl = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() ?? "");
  const fileName = typeof name === "string" && name.trim() ? name.trim() : fromUrl;
  if (!FILE_NAME.test(fileName)) return { ok: false, error: `'${fileName}' isn't a plain file name (letters, digits, dot, dash, underscore).` };
  return { ok: true, value: { spec: parsed.toString(), name: fileName } };
}

/** Stable id for a package: one entry per pip/npm package name or file name. */
export function packageId(kind: AgentPackageKind, name: string): string {
  return `${kind}-${name.toLowerCase().replace(/[^a-z0-9._-]+/g, "_")}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function reasonOf(v: Record<string, unknown>): string {
  return typeof v.reason === "string" ? v.reason.trim().slice(0, MAX_REASON) : "";
}

/**
 * Parses an agent's `.tool-requests.json`. `components` is the download catalog (every
 * plugin's components). Invalid entries are reported and skipped; duplicates are dropped.
 */
export function parseToolRequests(
  raw: string,
  components: readonly Pick<PluginComponent, "id" | "label">[],
): { items: ToolRequestItem[]; errors: string[] } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { items: [], errors: [`${TOOL_REQUESTS_FILE} isn't valid JSON.`] };
  }
  const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.requests) ? data.requests : null;
  if (!list) return { items: [], errors: [`${TOOL_REQUESTS_FILE} must be a JSON array of requests.`] };
  const items: ToolRequestItem[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const push = (key: string, item: ToolRequestItem) => {
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };
  for (const [i, entry] of list.entries()) {
    if (items.length >= MAX_ITEMS) {
      errors.push(`Only the first ${MAX_ITEMS} requests are kept.`);
      break;
    }
    if (!isRecord(entry)) {
      errors.push(`Request ${i + 1} isn't an object.`);
      continue;
    }
    const reason = reasonOf(entry);
    if (typeof entry.component === "string") {
      const c = components.find((x) => x.id === entry.component);
      if (!c) errors.push(`Request ${i + 1}: there's no download called '${entry.component}'.`);
      else push(`component:${c.id}`, { kind: "component", id: c.id, label: c.label, reason });
    } else if (entry.pip !== undefined) {
      const r = checkPipSpec(entry.pip);
      if (!r.ok) errors.push(`Request ${i + 1}: ${r.error}`);
      else push(packageId("pip", r.value.name), { kind: "pip", ...r.value, reason });
    } else if (entry.npm !== undefined) {
      const r = checkNpmSpec(entry.npm);
      if (!r.ok) errors.push(`Request ${i + 1}: ${r.error}`);
      else push(packageId("npm", r.value.name), { kind: "npm", ...r.value, reason });
    } else if (entry.file !== undefined) {
      const r = checkFileRequest(entry.file, entry.name);
      if (!r.ok) errors.push(`Request ${i + 1}: ${r.error}`);
      else push(packageId("file", r.value.name), { kind: "file", ...r.value, reason });
    } else {
      errors.push(`Request ${i + 1} needs one of "component", "pip", "npm" or "file".`);
    }
  }
  return { items, errors };
}

// ── Stored state ─────────────────────────────────────────────────────────────────────────

export function parseDesiredPackages(value: string | null | undefined): DesiredAgentPackages {
  if (!value) return {};
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { return {}; }
  if (!isRecord(raw)) return {};
  const out: DesiredAgentPackages = {};
  for (const [id, v] of Object.entries(raw)) {
    if (!isRecord(v) || typeof v.spec !== "string" || typeof v.name !== "string" || typeof v.requestedAt !== "string") continue;
    if (v.kind !== "pip" && v.kind !== "npm" && v.kind !== "file") continue;
    out[id] = {
      kind: v.kind,
      spec: v.spec,
      name: v.name,
      requestedAt: v.requestedAt,
      ...(typeof v.reason === "string" && { reason: v.reason }),
      ...(typeof v.taskId === "string" && { taskId: v.taskId }),
    };
  }
  return out;
}

const STATUSES = new Set<ToolRequestStatus>(["pending", "installing", "installed", "denied", "failed"]);

export function parseToolRequestState(value: string | null | undefined): ToolRequestState | null {
  if (!value) return null;
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { return null; }
  if (!isRecord(raw) || !Array.isArray(raw.items) || !STATUSES.has(raw.status as ToolRequestStatus) || typeof raw.requestedAt !== "string") return null;
  return raw as unknown as ToolRequestState;
}

/** Adds the approved non-component items to the desired packages (a re-approval re-requests them). */
export function addApprovedPackages(
  desired: DesiredAgentPackages,
  items: readonly ToolRequestItem[],
  taskId: string,
  now: Date,
): DesiredAgentPackages {
  const next = { ...desired };
  for (const item of items) {
    if (item.kind === "component") continue;
    next[packageId(item.kind, item.name)] = {
      kind: item.kind,
      spec: item.spec,
      name: item.name,
      requestedAt: now.toISOString(),
      taskId,
      ...(item.reason && { reason: item.reason }),
    };
  }
  return next;
}

export type ItemProgress = { state: "installed" } | { state: "waiting" } | { state: "failed"; error: string };

export type RequestProgress =
  | { state: "installed" }
  | { state: "waiting" }
  | { state: "failed"; error: string; failedItems: number[] };

/**
 * Where an approved request stands on one worker: still waiting while any item is, then
 * installed if every item is, else failed (naming every item that failed, so the agent hears
 * about all of them at once). `progressOf` answers per item.
 */
export function toolRequestProgress(
  items: readonly ToolRequestItem[],
  progressOf: (item: ToolRequestItem) => ItemProgress,
): RequestProgress {
  let waiting = false;
  const failedItems: number[] = [];
  const errors: string[] = [];
  items.forEach((item, i) => {
    const p = progressOf(item);
    if (p.state === "failed") {
      failedItems.push(i);
      errors.push(`${describeItem(item)}: ${p.error}`);
    } else if (p.state === "waiting") {
      waiting = true;
    }
  });
  if (waiting) return { state: "waiting" };
  return failedItems.length > 0 ? { state: "failed", error: errors.join("; "), failedItems } : { state: "installed" };
}

/**
 * The `failedAttempts` a new request starts with: carried over from the previous request
 * when that one failed (the agent is retrying), else 0 — a request that worked or was decided
 * by the user resets the count.
 */
export function carriedFailedAttempts(previous: ToolRequestState | null): number {
  return previous?.status === "failed" ? previous.failedAttempts ?? 1 : 0;
}

export function describeItem(item: ToolRequestItem): string {
  switch (item.kind) {
    case "component": return item.label;
    case "pip": return `Python package ${item.spec}`;
    case "npm": return `npm package ${item.spec}`;
    case "file": return `File ${item.name}`;
  }
}

// ── Prompt sections ──────────────────────────────────────────────────────────────────────

/**
 * The "## Requesting tools" system-prompt section, for every workload. `available` is the
 * download catalog this worker doesn't have yet.
 */
export function buildToolRequestPromptSection(
  workspacePath: string,
  available: readonly Pick<PluginComponent, "id" | "label" | "purpose">[],
): string {
  const lines = [
    "## Requesting tools",
    "",
    "If the task needs a tool, package or model file that isn't available here, **don't install it yourself and don't settle for a workaround** (no `pip install`, `npm install`, `apt`, or downloading programs or models yourself). Ask for it instead:",
    "",
    `1. Write a JSON array to \`${workspacePath}/${TOOL_REQUESTS_FILE}\` (the workspace root, outside any repository). Each entry has a \`reason\` (one sentence the user will read) and one of:`,
    "   - `\"component\": \"<id>\"` — one of the downloads listed below (preferred when one fits);",
    "   - `\"pip\": \"name==1.2.3\"` — a Python package (installed for `python3`);",
    "   - `\"npm\": \"name@1.2.3\"` — an npm package (its commands go on PATH, and `require()` finds it);",
    "   - `\"file\": \"https://…\", \"name\": \"model.onnx\"` — a model or data file to download.",
    "   Pin versions you know work. Ask only for what this task actually needs.",
    "   **Check every name, version and URL before you ask** — one wrong character means a failed download and a wasted round trip. Copy them from the official source (the project's docs, its model list in the source code, PyPI, npm) rather than from memory, and check what you can from here: a file URL should answer 200 to `curl -sIL -o /dev/null -w '%{http_code}' <url>`, and `pip index versions <name>` / `npm view <name> versions` list what exists.",
    "   The same goes for a tool that is here but doesn't work — an import error, a missing dependency or model file: request what's missing (re-requesting the package is fine) instead of dropping the approach.",
    "2. Then stop: end your turn with a short message saying what you asked for and why. Don't keep working around the missing tool.",
    "",
    "The task pauses until the user approves. Approved tools are installed for every later task too, and this task then resumes in this same workspace, with a note saying what's installed. If the user declines, you'll resume and should finish as well as you can without it. If a download fails, you'll resume with the error and can fix the request or carry on without it.",
  ];
  if (available.length > 0) {
    lines.push("", "Downloads available to request:", ...available.map((c) => `- \`${c.id}\` — **${c.label}**: ${c.purpose}`));
  }
  return lines.join("\n");
}

/** Told to the resumed run, once: what the user decided about its request. */
export function buildToolRequestResumeSection(state: ToolRequestState, downloadsDir: string): string {
  const list = state.items.map((i) => `- ${describeItem(i)}`).join("\n");
  const note = state.note ? `\n\nThe user's note: ${state.note}` : "";
  if (state.status === "installed") {
    const files = state.items.some((i) => i.kind === "file") ? `\n\nDownloaded files are in \`${downloadsDir}\` (also in the \`CTM_AGENT_FILES_DIR\` environment variable).` : "";
    return `## Your tool request was approved\nThese are now installed, and on PATH / importable where that applies:\n${list}${files}${note}\n\nCarry on with the task using them. Your earlier work is still in the workspace.`;
  }
  if (state.status === "denied") {
    return `## Your tool request was declined\nThe user chose not to install:\n${list}${note}\n\nFinish the task as well as you can without them, and don't ask for them again. Say in your final message what that meant for the result. Your earlier work is still in the workspace.`;
  }
  if (state.status === "failed") return buildToolRequestFailedSection(state, downloadsDir);
  return "";
}

/** Told to the resumed run, once, when a download it asked for failed. */
function buildToolRequestFailedSection(state: ToolRequestState, downloadsDir: string): string {
  const failedSet = new Set(state.failedItems ?? state.items.map((_, i) => i));
  const failed = state.items.filter((_, i) => failedSet.has(i));
  const installed = state.items.filter((_, i) => !failedSet.has(i));
  const describe = (i: ToolRequestItem) => (i.kind === "component" || i.kind === "file" ? `- ${describeItem(i)}${i.kind === "file" ? ` (${i.spec})` : ""}` : `- ${describeItem(i)}`);
  const lines = [
    "## A tool you asked for couldn't be installed",
    "",
    "These failed to install:",
    ...failed.map(describe),
  ];
  if (state.error) lines.push("", `The error: ${state.error}`);
  if (installed.length > 0) {
    lines.push("", "These did install and are available now:", ...installed.map(describe));
    if (installed.some((i) => i.kind === "file")) lines.push(`Downloaded files are in \`${downloadsDir}\` (also \`CTM_AGENT_FILES_DIR\`).`);
  }
  if (state.note) lines.push("", `The user's note: ${state.note}`);
  const attempts = state.failedAttempts ?? 1;
  if (attempts >= MAX_TOOL_REQUEST_FAILURES) {
    lines.push(
      "",
      `${attempts} tool requests in a row have failed, so **don't ask again**. Finish the task as well as you can with what's installed, and say in your final message what's missing and what that meant for the result. Your earlier work is still in the workspace.`,
    );
    return lines.join("\n");
  }
  lines.push(
    "",
    "Work out why before doing anything else, then take the first of these that fits:",
    "",
    "1. **Check your request for a mistake.** Compare every name, version and URL you asked for, character by character, with the official source (the project's docs, its model list in the source code, PyPI, npm). An HTTP 403/404 on a file usually means the URL is wrong, not that the server is down. If you find the mistake, verify the corrected one (`curl -sIL -o /dev/null -w '%{http_code}' <url>` should print 200; `pip index versions <name>`, `npm view <name> versions`) and ask for it again the same way as before.",
    "2. **Ask for an alternative** if what you asked for really isn't available: another version, a mirror, a different model or package that does the job. Check it exists before you ask.",
    "3. **Carry on without it** if the task can be done well enough with what's already installed or another approach that needs no download. Then just continue, and say in your final message what you used instead.",
    "",
    `Your earlier work is still in the workspace. Don't install anything yourself. (Failed requests so far: ${attempts} of ${MAX_TOOL_REQUEST_FAILURES}.)`,
  );
  return lines.join("\n");
}

/** "## Agent packages" in the prompt: what earlier approvals already installed. */
export function buildAgentPackagesPrompt(installed: readonly DesiredAgentPackage[], downloadsDir: string): string {
  if (installed.length === 0) return "";
  const pip = installed.filter((p) => p.kind === "pip").map((p) => p.spec);
  const npm = installed.filter((p) => p.kind === "npm").map((p) => p.spec);
  const files = installed.filter((p) => p.kind === "file").map((p) => p.name);
  const lines = ["## Agent packages", "", "Installed earlier at the user's approval and available to you:"];
  if (pip.length) lines.push(`- Python (for \`python3\`): ${pip.join(", ")}`);
  if (npm.length) lines.push(`- npm (commands on PATH, \`require()\` works): ${npm.join(", ")}`);
  if (files.length) lines.push(`- Files in \`${downloadsDir}\`: ${files.join(", ")}`);
  return lines.join("\n");
}

// ── Agent tools view (Files → Agent tools) ───────────────────────────────────────────────

export type PackageViewStatus = "installed" | "installing" | "queued" | "removing" | "failed";

export interface PackageView {
  id: string;
  kind: AgentPackageKind;
  name: string;
  spec: string;
  reason: string | null;
  taskId: string | null;
  status: PackageViewStatus;
  detail: string | null;
  sizeBytes: number | null;
}

/** A worker's reported status for one package (the `pkg:`-prefixed heartbeat entries). */
interface ReportedPackageStatus {
  state: string;
  step?: string;
  error?: string;
  requestedAt?: string;
  version?: string;
  sizeBytes?: number;
}

/**
 * Every package that's wanted or still on a live worker, with its state across those workers.
 * `reported` is each live worker's `components` heartbeat JSON, already parsed.
 */
export function packageViews(desired: DesiredAgentPackages, reported: Record<string, ReportedPackageStatus>[]): PackageView[] {
  const ids = new Set(Object.keys(desired));
  for (const r of reported) for (const key of Object.keys(r)) if (key.startsWith(PACKAGE_STATUS_PREFIX)) ids.add(key.slice(PACKAGE_STATUS_PREFIX.length));
  const views: PackageView[] = [];
  for (const id of ids) {
    const want = desired[id];
    const statuses = reported.map((r) => r[PACKAGE_STATUS_PREFIX + id]).filter((s): s is ReportedPackageStatus => !!s);
    const installed = statuses.find((s) => s.state === "installed");
    const installing = statuses.find((s) => s.state === "installing");
    const failed = statuses.find((s) => s.state === "failed" && s.requestedAt === want?.requestedAt);
    const kind = want?.kind ?? (id.split("-")[0] as AgentPackageKind);
    let status: PackageViewStatus;
    let detail: string | null = null;
    if (!want) status = "removing";
    else if (installing) { status = "installing"; detail = installing.step ?? null; }
    else if (failed) { status = "failed"; detail = failed.error ?? null; }
    else if (installed && installed.version === want.spec) status = "installed";
    else { status = "queued"; detail = "Waiting for a worker"; }
    views.push({
      id,
      kind,
      name: want?.name ?? id.slice(kind.length + 1),
      spec: want?.spec ?? installed?.version ?? "",
      reason: want?.reason ?? null,
      taskId: want?.taskId ?? null,
      status,
      detail,
      sizeBytes: installed?.sizeBytes ?? null,
    });
  }
  return views.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}
