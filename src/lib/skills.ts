// Skills Library — the pure half (no I/O, unit-tested in __tests__/skills.test.ts).
//
// A skill is a named, reusable set of instructions for agents. It's either written by
// hand (UI, REST API, MCP — `source: "manual"`) or synced from a watched Git repository
// (`source: "git"`). Git-sourced skills are read-only everywhere: the repository is the
// source of truth, and the next sync would overwrite any edit anyway.
//
// Here: input validation, the SKILL.md parser (YAML frontmatter for name/description,
// markdown body for content), repo-config validation and the sync planner that decides
// which skills a sync creates, updates and deletes. The DB half is skills-store.ts, the
// Git half skills-sync.ts.

import { describeSkillFiles, publicSkillFile, type SkillFileRecord } from "./skill-files";

export const SKILL_SOURCES = ["manual", "git"] as const;
export type SkillSource = (typeof SKILL_SOURCES)[number];

export const SKILL_NAME_MAX = 100;
export const SKILL_DESCRIPTION_MAX = 1024;
/** 200 KB of instructions is far more than any sensible skill. */
export const SKILL_CONTENT_MAX = 200_000;
/** File name a watched repo's skill must have (matched case-insensitively). */
export const SKILL_FILE_NAME = "SKILL.md";
export const DEFAULT_SYNC_INTERVAL_MINUTES = 5;
export const MIN_SYNC_INTERVAL_MINUTES = 1;
export const MAX_SYNC_INTERVAL_MINUTES = 24 * 60;

export const GIT_SKILL_READ_ONLY =
  "This skill is synced from a Git repository and is read-only. Edit its SKILL.md in the repository instead; the next sync picks the change up.";

export function duplicateSkillNameError(name: string): string {
  return `A skill named "${name}" already exists.`;
}

export interface SkillRecord {
  id: string;
  name: string;
  description: string;
  content: string;
  source: string;
  repoId: string | null;
  repoUrl: string | null;
  repoPath: string | null;
  commitSha: string | null;
  /** Built-in system skill key ("voice"); null/absent for ordinary skills. */
  builtIn?: string | null;
  /** Attached files (skill-files.ts), when the query included them. */
  files?: SkillFileRecord[];
  createdAt: Date;
  updatedAt: Date;
}

/** API/MCP view of a skill, with `readOnly` spelled out so clients don't have to know the rule. */
export function publicSkill(skill: SkillRecord) {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    content: skill.content,
    source: skill.source as SkillSource,
    readOnly: isReadOnlySkill(skill),
    builtIn: skill.builtIn ?? null,
    repoId: skill.repoId,
    repoUrl: skill.repoUrl,
    repoPath: skill.repoPath,
    commitSha: skill.commitSha,
    files: (skill.files ?? []).map(publicSkillFile),
    createdAt: skill.createdAt.toISOString(),
    updatedAt: skill.updatedAt.toISOString(),
  };
}
export type PublicSkill = ReturnType<typeof publicSkill>;

export function isReadOnlySkill(skill: { source: string }): boolean {
  return skill.source === "git";
}

/** A built-in system skill (the Voice skill): can't be deleted or renamed, and keeps versions. */
export function isBuiltInSkill(skill: { builtIn?: string | null }): boolean {
  return !!skill.builtIn;
}

export const BUILT_IN_SKILL_PROTECTED =
  "This is a built-in skill: it can't be deleted or renamed. Edit its content instead (its version history lets you roll back).";

// ---------------------------------------------------------------------------
// Input validation (create/update from the UI, REST API and MCP)
// ---------------------------------------------------------------------------

export interface SkillInput {
  name: string;
  description: string;
  content: string;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function validateSkillName(raw: unknown): ParseResult<string> {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, error: "name is required" };
  const name = raw.trim();
  if (name.length > SKILL_NAME_MAX) return { ok: false, error: `name must be at most ${SKILL_NAME_MAX} characters` };
  if (/[\r\n\t]/.test(name)) return { ok: false, error: "name must be a single line" };
  return { ok: true, value: name };
}

function optionalText(raw: unknown, field: string, max: number): ParseResult<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: "" };
  if (typeof raw !== "string") return { ok: false, error: `${field} must be a string` };
  if (raw.length > max) return { ok: false, error: `${field} must be at most ${max} characters` };
  return { ok: true, value: raw };
}

/**
 * Parses a create (`partial` false: name required) or update (`partial` true: every field
 * optional, at least one present) request body. Unknown keys are ignored; fields only a
 * sync may set (source, repo, commit) can't be passed in.
 */
export function parseSkillInput(body: unknown, partial: false): ParseResult<SkillInput>;
export function parseSkillInput(body: unknown, partial: true): ParseResult<Partial<SkillInput>>;
export function parseSkillInput(body: unknown, partial: boolean): ParseResult<Partial<SkillInput>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Expected a JSON object" };
  const b = body as Record<string, unknown>;
  const out: Partial<SkillInput> = {};

  if (b.name !== undefined || !partial) {
    const name = validateSkillName(b.name);
    if (!name.ok) return name;
    out.name = name.value;
  }
  const description = optionalText(b.description, "description", SKILL_DESCRIPTION_MAX);
  if (!description.ok) return description;
  if (description.value !== undefined) out.description = description.value.trim();
  else if (!partial) out.description = "";

  const content = optionalText(b.content, "content", SKILL_CONTENT_MAX);
  if (!content.ok) return content;
  if (content.value !== undefined) out.content = content.value;
  else if (!partial) out.content = "";

  if (partial && Object.keys(out).length === 0) {
    return { ok: false, error: "Nothing to update: pass name, description and/or content" };
  }
  return { ok: true, value: out };
}

export interface SkillListFilter {
  q?: string;
  source?: SkillSource;
}

/** Parses `?q=&source=` (REST) or the equivalent MCP arguments. */
export function parseSkillListFilter(q: unknown, source: unknown): ParseResult<SkillListFilter> {
  const filter: SkillListFilter = {};
  if (typeof q === "string" && q.trim()) filter.q = q.trim();
  if (source !== undefined && source !== null && source !== "" && source !== "all") {
    if (!SKILL_SOURCES.includes(source as SkillSource)) {
      return { ok: false, error: `source must be one of: ${SKILL_SOURCES.join(", ")}` };
    }
    filter.source = source as SkillSource;
  }
  return { ok: true, value: filter };
}

/** Case-insensitive search over name, description and content (in that order of relevance). */
export function filterSkills<T extends Pick<SkillRecord, "name" | "description" | "content" | "source">>(
  skills: T[],
  filter: SkillListFilter,
): T[] {
  const q = filter.q?.toLowerCase();
  const rank = (s: T) => {
    if (!q) return 0;
    if (s.name.toLowerCase().includes(q)) return 0;
    if (s.description.toLowerCase().includes(q)) return 1;
    return 2;
  };
  return skills
    .filter((s) => !filter.source || s.source === filter.source)
    .filter((s) => !q || [s.name, s.description, s.content].some((v) => v.toLowerCase().includes(q)))
    .map((s, i) => ({ s, i, r: rank(s) }))
    .sort((a, b) => a.r - b.r || a.s.name.localeCompare(b.s.name) || a.i - b.i)
    .map(({ s }) => s);
}

// ---------------------------------------------------------------------------
// SKILL.md parser
// ---------------------------------------------------------------------------

export interface ParsedSkillFile {
  /** From frontmatter `name`; null when absent (the caller falls back to the directory name). */
  name: string | null;
  description: string;
  /** The markdown body after the frontmatter, trimmed. */
  content: string;
}

function unquote(value: string): string {
  const v = value.trim();
  const dq = v.match(/^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/);
  if (dq) return dq[1].replace(/\\(["\\nt])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
  const sq = v.match(/^'((?:[^']|'')*)'\s*(?:#.*)?$/);
  if (sq) return sq[1].replace(/''/g, "'");
  // Unquoted: drop a trailing " # comment".
  return v.replace(/\s+#.*$/, "");
}

/**
 * Minimal YAML reader for skill frontmatter: top-level `key: value` scalars (plain, single-
 * or double-quoted) and `|`/`>` block scalars. Nested maps and lists under other keys are
 * skipped — only `name` and `description` matter here, and a full YAML dependency isn't
 * worth it for two strings.
 */
export function parseFrontmatter(yaml: string): Record<string, string> {
  const lines = yaml.replace(/\r\n?/g, "\n").split("\n");
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#") || /^\s/.test(line)) continue;
    const m = line.match(/^([A-Za-z0-9_-]+)\s*:(.*)$/);
    if (!m) continue;
    const key = m[1];
    const rest = m[2].trim();
    const block = rest.match(/^([|>])([+-]?)\s*(#.*)?$/);
    if (block) {
      const body: string[] = [];
      let indent: number | null = null;
      while (i + 1 < lines.length && (lines[i + 1].trim() === "" || /^\s/.test(lines[i + 1]))) {
        const next = lines[++i];
        if (next.trim() === "") { body.push(""); continue; }
        if (indent === null) indent = next.length - next.trimStart().length;
        body.push(next.slice(Math.min(indent, next.length - next.trimStart().length)));
      }
      while (body.length && body[body.length - 1] === "") body.pop();
      out[key] = block[1] === "|"
        ? body.join("\n")
        // Folded: lines of a paragraph join with spaces, blank lines separate paragraphs.
        : body.join("\n").split(/\n[ \t]*\n/).map((para) => para.split("\n").join(" ")).join("\n");
      continue;
    }
    // Plain scalar that continues on indented lines (folded with spaces).
    let value = rest;
    if (!/^["']/.test(value)) {
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) value += ` ${lines[++i].trim()}`;
    }
    out[key] = unquote(value);
  }
  return out;
}

/**
 * Splits a SKILL.md into frontmatter fields and body. A file without frontmatter is all
 * body. Throws on frontmatter that opens but never closes, since guessing would turn the
 * whole file into a broken skill.
 */
export function parseSkillFile(text: string): ParsedSkillFile {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!/^---[ \t]*\n/.test(normalized)) {
    return { name: null, description: "", content: normalized.trim() };
  }
  const afterOpen = normalized.slice(normalized.indexOf("\n") + 1);
  const close = afterOpen.match(/^---[ \t]*$/m);
  if (!close || close.index === undefined) throw new Error("frontmatter starts with --- but is never closed");
  const fields = parseFrontmatter(afterOpen.slice(0, close.index));
  const body = afterOpen.slice(close.index + close[0].length);
  const name = fields.name?.trim() || null;
  return { name, description: (fields.description ?? "").trim(), content: body.trim() };
}

// ---------------------------------------------------------------------------
// Watched repositories
// ---------------------------------------------------------------------------

export interface SkillRepoInput {
  url: string;
  branch: string;
  subdirectory: string;
  intervalMinutes: number;
  enabled: boolean;
}

/** True when the URL embeds credentials (https://user:token@host/…), which must never be stored. */
export function urlHasCredentials(url: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return false;
  try {
    const u = new URL(url);
    return Boolean(u.password) || (Boolean(u.username) && u.protocol !== "ssh:");
  } catch {
    return false;
  }
}

/** Normalizes a repo subdirectory: forward slashes, no leading/trailing slash, no `..`. */
export function normalizeSubdirectory(raw: string): ParseResult<string> {
  const parts = raw.replace(/\\/g, "/").split("/").map((p) => p.trim()).filter((p) => p && p !== ".");
  if (parts.some((p) => p === "..")) return { ok: false, error: "subdirectory must stay inside the repository" };
  if (parts[0] === ".git") return { ok: false, error: "subdirectory can't be inside .git" };
  return { ok: true, value: parts.join("/") };
}

const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]+$/;

export function parseSkillRepoInput(body: unknown, partial: false): ParseResult<SkillRepoInput>;
export function parseSkillRepoInput(body: unknown, partial: true): ParseResult<Partial<SkillRepoInput>>;
export function parseSkillRepoInput(body: unknown, partial: boolean): ParseResult<Partial<SkillRepoInput>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Expected a JSON object" };
  const b = body as Record<string, unknown>;
  const out: Partial<SkillRepoInput> = {};

  if (b.url !== undefined || !partial) {
    if (typeof b.url !== "string" || !b.url.trim()) return { ok: false, error: "url is required" };
    const url = b.url.trim();
    if (!/^(https?:\/\/|ssh:\/\/|git@[^:]+:|file:\/\/)/.test(url)) {
      return { ok: false, error: "url must be an https://, ssh:// or git@host:org/repo Git URL" };
    }
    if (urlHasCredentials(url)) {
      return {
        ok: false,
        error: "Don't put credentials in the URL. Private repositories use the Git token or SSH key from Settings → Git.",
      };
    }
    out.url = url;
  }
  if (b.branch !== undefined || !partial) {
    const branch = typeof b.branch === "string" && b.branch.trim() ? b.branch.trim() : "main";
    if (!BRANCH_RE.test(branch)) return { ok: false, error: "branch is not a valid Git branch name" };
    out.branch = branch;
  }
  if (b.subdirectory !== undefined || !partial) {
    if (b.subdirectory !== undefined && b.subdirectory !== null && typeof b.subdirectory !== "string") {
      return { ok: false, error: "subdirectory must be a string" };
    }
    const sub = normalizeSubdirectory(typeof b.subdirectory === "string" ? b.subdirectory : "");
    if (!sub.ok) return sub;
    out.subdirectory = sub.value;
  }
  if (b.intervalMinutes !== undefined || !partial) {
    const raw = b.intervalMinutes ?? DEFAULT_SYNC_INTERVAL_MINUTES;
    const n = typeof raw === "string" ? Number(raw) : raw;
    if (typeof n !== "number" || !Number.isInteger(n) || n < MIN_SYNC_INTERVAL_MINUTES || n > MAX_SYNC_INTERVAL_MINUTES) {
      return {
        ok: false,
        error: `intervalMinutes must be a whole number from ${MIN_SYNC_INTERVAL_MINUTES} to ${MAX_SYNC_INTERVAL_MINUTES}`,
      };
    }
    out.intervalMinutes = n;
  }
  if (b.enabled !== undefined || !partial) {
    if (b.enabled !== undefined && typeof b.enabled !== "boolean") return { ok: false, error: "enabled must be a boolean" };
    out.enabled = b.enabled === undefined ? true : (b.enabled as boolean);
  }
  if (partial && Object.keys(out).length === 0) return { ok: false, error: "Nothing to update" };
  return { ok: true, value: out };
}

/** Whether a watched repo is due for an automatic sync. A sync already running is never due. */
export function isSyncDue(
  repo: { enabled: boolean; intervalMinutes: number; lastSyncedAt: Date | null; lastSyncStatus: string; updatedAt?: Date },
  now: Date,
): boolean {
  if (!repo.enabled) return false;
  if (repo.lastSyncStatus === "syncing") {
    // A sync whose process died mid-way would otherwise stay "syncing" forever.
    const since = repo.updatedAt?.getTime() ?? 0;
    return now.getTime() - since > 30 * 60_000;
  }
  if (!repo.lastSyncedAt) return true;
  return now.getTime() - repo.lastSyncedAt.getTime() >= repo.intervalMinutes * 60_000;
}

// ---------------------------------------------------------------------------
// Sync planning
// ---------------------------------------------------------------------------

/** A SKILL.md found in the repo checkout. */
export interface SkillFileEntry {
  /** Path relative to the repo root, forward slashes, e.g. "skills/pdf-tools/SKILL.md". */
  repoPath: string;
  text: string;
}

export interface PlannedSkill {
  name: string;
  description: string;
  content: string;
  repoPath: string;
}

export interface SkillSyncPlan {
  create: PlannedSkill[];
  update: (PlannedSkill & { id: string })[];
  /** Ids of this repo's skills whose files are gone. */
  delete: string[];
  /** Skills present and unchanged (counted for the status line). */
  unchanged: number;
  /** Per-file problems; those files' existing skills are left alone. */
  problems: { repoPath: string; error: string }[];
}

/** Fallback skill name: the directory holding the SKILL.md (or the repo's name for a root SKILL.md). */
export function skillNameFromPath(repoPath: string, repoUrl: string): string {
  const parts = repoPath.split("/");
  if (parts.length >= 2) return parts[parts.length - 2];
  const last = repoUrl.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).pop();
  return last || "skill";
}

/**
 * Decides what a sync changes. `existing` are this repo's skills; `takenNames` maps every
 * *other* skill's name (manual ones and other repos') to where it comes from, since names
 * are unique across the whole library.
 *
 * Rules: a file is matched to an existing skill by path; a skill whose file is gone is
 * deleted; a file that fails to parse or whose name clashes keeps its existing skill (a
 * typo in a frontmatter shouldn't silently delete a skill agents rely on) and is reported.
 */
export function planSkillSync(input: {
  repoUrl: string;
  files: SkillFileEntry[];
  existing: Pick<SkillRecord, "id" | "name" | "description" | "content" | "repoPath">[];
  takenNames: Map<string, string>;
}): SkillSyncPlan {
  const plan: SkillSyncPlan = { create: [], update: [], delete: [], unchanged: 0, problems: [] };
  const byPath = new Map(input.existing.map((s) => [s.repoPath ?? "", s]));
  const keepPaths = new Set<string>();
  const claimed = new Map<string, string>(); // name → repoPath, within this sync

  const parsed: PlannedSkill[] = [];
  for (const file of [...input.files].sort((a, b) => a.repoPath.localeCompare(b.repoPath))) {
    keepPaths.add(file.repoPath);
    let p: ParsedSkillFile;
    try {
      p = parseSkillFile(file.text);
    } catch (err) {
      plan.problems.push({ repoPath: file.repoPath, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const nameCheck = validateSkillName(p.name ?? skillNameFromPath(file.repoPath, input.repoUrl));
    if (!nameCheck.ok) {
      plan.problems.push({ repoPath: file.repoPath, error: nameCheck.error });
      continue;
    }
    const name = nameCheck.value;
    if (claimed.has(name)) {
      plan.problems.push({ repoPath: file.repoPath, error: `name "${name}" is also used by ${claimed.get(name)}` });
      continue;
    }
    const other = input.takenNames.get(name);
    if (other) {
      plan.problems.push({ repoPath: file.repoPath, error: `name "${name}" is already taken by ${other}` });
      continue;
    }
    claimed.set(name, file.repoPath);
    parsed.push({
      name,
      description: p.description.slice(0, SKILL_DESCRIPTION_MAX),
      content: p.content.slice(0, SKILL_CONTENT_MAX),
      repoPath: file.repoPath,
    });
  }

  for (const skill of input.existing) {
    if (!keepPaths.has(skill.repoPath ?? "")) plan.delete.push(skill.id);
  }
  for (const p of parsed) {
    const current = byPath.get(p.repoPath);
    if (!current) plan.create.push(p);
    else if (current.name !== p.name || current.description !== p.description || current.content !== p.content) {
      plan.update.push({ ...p, id: current.id });
    } else plan.unchanged++;
  }
  return plan;
}

/** One-line status for the UI, e.g. "2 added, 1 updated, 1 removed, 5 unchanged". */
export function summarizeSyncPlan(plan: SkillSyncPlan): string {
  const parts = [
    plan.create.length && `${plan.create.length} added`,
    plan.update.length && `${plan.update.length} updated`,
    plan.delete.length && `${plan.delete.length} removed`,
    `${plan.unchanged} unchanged`,
  ].filter(Boolean);
  return parts.join(", ");
}

/** Error text stored on the repo for files a sync had to skip (null when there were none). */
export function describeSyncProblems(problems: SkillSyncPlan["problems"]): string | null {
  if (!problems.length) return null;
  const shown = problems.slice(0, 10).map((p) => `${p.repoPath}: ${p.error}`);
  if (problems.length > shown.length) shown.push(`…and ${problems.length - shown.length} more`);
  return `Skipped ${problems.length} skill file${problems.length === 1 ? "" : "s"}:\n${shown.join("\n")}`;
}

/** Strips credentials an error message may echo back (git prints the remote URL it used). */
export function redactGitError(message: string): string {
  return message
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1***@")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,})\b/g, "***")
    .slice(0, 2000);
}

/**
 * Browser link to a Git-sourced skill's file at its commit (and to the commit), for
 * GitHub/GitLab/Bitbucket-style hosts. Null for URLs with no web view (file://, unknown).
 */
export function skillWebLinks(
  repoUrl: string | null,
  repoPath: string | null,
  commitSha: string | null,
): { file: string | null; commit: string | null } {
  if (!repoUrl || !commitSha) return { file: null, commit: null };
  let base: string | null = null;
  const ssh = repoUrl.match(/^git@([^:]+):(.+?)(?:\.git)?\/?$/);
  if (ssh) base = `https://${ssh[1]}/${ssh[2]}`;
  else if (/^https?:\/\//.test(repoUrl)) base = repoUrl.replace(/\.git\/?$/, "").replace(/\/$/, "");
  if (!base) return { file: null, commit: null };
  const bitbucket = base.includes("bitbucket.org");
  return {
    commit: `${base}/${bitbucket ? "commits" : "commit"}/${commitSha}`,
    file: repoPath ? `${base}/${bitbucket ? "src" : "blob"}/${commitSha}/${repoPath}` : null,
  };
}

// ---------------------------------------------------------------------------
// Giving skills to task agents
// ---------------------------------------------------------------------------
//
// Every task run gets the whole Skills Library: the worker writes each skill to
// `<workspace>/.claude/skills/<dir>/SKILL.md` (skills-runtime.ts). The workspace root is
// outside every repo and outside output/, so the copies are never committed or saved to
// Files. The Claude CLI runs with the workspace root as its cwd, so it discovers them as
// project skills on its own; every provider (Codex, the API providers, team stages) is
// also told about them in the prompt (buildSkillsPrompt()), with the path to read.

/** Where the skills go, relative to the workspace root. */
export const AGENT_SKILLS_DIR = ".claude/skills";
/** Claude Code skill names: lowercase letters, digits and hyphens, at most 64 characters. */
const AGENT_SKILL_DIR_MAX = 64;
/** Per-skill description length in the prompt; the full text is in the SKILL.md. */
const PROMPT_DESCRIPTION_MAX = 300;

export interface AgentSkill {
  /** The skill's name in the library. */
  name: string;
  /** Directory under AGENT_SKILLS_DIR, also the `name` in the written frontmatter. */
  dir: string;
  description: string;
  content: string;
  /** Files copied next to its SKILL.md. */
  files: SkillFileRecord[];
}

/** A Claude Code–style skill id for a library name: "Release Notes v2" → "release-notes-v2". */
export function agentSkillSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, AGENT_SKILL_DIR_MAX)
    .replace(/-+$/g, "");
  return slug || "skill";
}

/**
 * Maps library skills to the directories they're written to. Names are unique in the
 * library but slugs may not be ("Deploy" and "deploy!"), so a clash gets "-2", "-3", ….
 * Sorted by name so the directories don't shuffle between runs.
 */
export function planAgentSkills(skills: Pick<SkillRecord, "name" | "description" | "content" | "files">[]): AgentSkill[] {
  const used = new Set<string>();
  return [...skills]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => {
      const base = agentSkillSlug(s.name);
      let dir = base;
      for (let n = 2; used.has(dir); n++) {
        const suffix = `-${n}`;
        dir = `${base.slice(0, AGENT_SKILL_DIR_MAX - suffix.length).replace(/-+$/g, "")}${suffix}`;
      }
      used.add(dir);
      return { name: s.name, dir, description: s.description.trim(), content: s.content, files: s.files ?? [] };
    });
}

function agentSkillDescription(skill: AgentSkill): string {
  const text = skill.description.replace(/\s+/g, " ").trim();
  return text || `"${skill.name}" from the Skills Library.`;
}

/**
 * The SKILL.md written for an agent: frontmatter Claude Code reads (`name`, `description`,
 * JSON-quoted, which is valid YAML) and the skill's content as the body.
 */
export function agentSkillFile(skill: AgentSkill): string {
  const frontmatter = [
    "---",
    `name: ${skill.dir}`,
    `description: ${JSON.stringify(agentSkillDescription(skill))}`,
    "---",
  ].join("\n");
  return `${frontmatter}\n\n# ${skill.name}\n\n${skill.content.trim()}\n`;
}

/**
 * "## Skills Library" prompt section listing every skill with the path of its SKILL.md. With
 * `allowUpdates` it also explains SKILL_UPDATES_FILE, so an agent the user asks to change a
 * skill can send the change back to the library (and the section is there even with no skills,
 * so one can be created).
 */
export function buildSkillsPrompt(
  skills: AgentSkill[],
  pathOf: (s: AgentSkill) => string,
  options: { allowUpdates?: boolean } = {},
): string {
  if (skills.length === 0 && !options.allowUpdates) return "";
  const lines = ["## Skills Library", ""];
  if (skills.length > 0) {
    lines.push(
      "The user keeps reusable instructions (skills) in the task manager's Skills Library, and they're available to you on this machine. Before you start, look through the list below. When a skill's description fits the task or part of it, read its SKILL.md in full and follow it. Ignore skills that don't apply. Don't modify, move or delete these files: they're copies, rewritten from the library on every run, so editing them changes nothing.",
      "",
    );
    if (skills.some((s) => s.files.length > 0)) {
      lines.push(
        "Some skills have attached files (reference pictures, templates, scripts, …), named after the skill's path. They're in the same folder as its SKILL.md, so relative paths in the skill work from there. When you follow a skill, open the attachments it relies on, pictures included.",
        "",
      );
    }
    for (const s of skills) {
      let description = agentSkillDescription(s);
      if (description.length > PROMPT_DESCRIPTION_MAX) description = `${description.slice(0, PROMPT_DESCRIPTION_MAX - 1).trimEnd()}…`;
      lines.push(`- **${s.name}** — ${description} (\`${pathOf(s)}\`)${describeSkillFiles(s.files)}`);
    }
  } else {
    lines.push("The user's Skills Library (reusable instructions for agents) is empty.");
  }
  if (options.allowUpdates) lines.push("", buildSkillUpdatesSection());
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Agents changing the Skills Library
// ---------------------------------------------------------------------------
//
// The staged SKILL.md files are copies (replaced on every run), so an agent editing one in
// place changes nothing. When the user asks a task to change or add a skill, the agent writes
// the new SKILL.md somewhere in the workspace and lists it in SKILL_UPDATES_FILE; after a
// successful run the worker (applyRequestedSkillUpdates()) applies it through skills-store.ts,
// so Git-sourced skills stay read-only and names stay unique.

export const SKILL_UPDATES_FILE = ".skill-updates.json";
export const SKILL_UPDATES_PROCESSED_FILE = ".skill-updates.processed.json";
export const MAX_SKILL_UPDATES = 20;

export interface SkillUpdateRequest {
  /** The skill's name in the library (a new name creates a skill). */
  skill: string;
  /** The new SKILL.md, relative to the workspace root. */
  path: string;
}

function isSafeRelativePath(p: string): boolean {
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  const parts = p.split("/").filter((x) => x !== "" && x !== ".");
  return parts.length > 0 && !parts.includes("..");
}

/**
 * Parses SKILL_UPDATES_FILE: a JSON array of `{ skill, path }`. Bad entries are dropped with a
 * warning naming them, the rest are kept; never throws.
 */
export function parseSkillUpdateRequests(raw: string): { requests: SkillUpdateRequest[]; warnings: string[] } {
  const warnings: string[] = [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { requests: [], warnings: [`${SKILL_UPDATES_FILE} isn't valid JSON, no skills were changed.`] };
  }
  if (!Array.isArray(data)) return { requests: [], warnings: [`${SKILL_UPDATES_FILE} must be a JSON array, no skills were changed.`] };
  if (data.length > MAX_SKILL_UPDATES) {
    warnings.push(`Only the first ${MAX_SKILL_UPDATES} of ${data.length} entries were applied.`);
    data = data.slice(0, MAX_SKILL_UPDATES);
  }
  const requests: SkillUpdateRequest[] = [];
  const seen = new Set<string>();
  (data as unknown[]).forEach((entry, i) => {
    const label = `Entry ${i + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return void warnings.push(`${label} isn't an object, skipped.`);
    const e = entry as Record<string, unknown>;
    const name = validateSkillName(e.skill);
    if (!name.ok) return void warnings.push(`${label}: 'skill' — ${name.error}. Skipped.`);
    const p = typeof e.path === "string" ? e.path.trim().replace(/^\.\//, "") : "";
    if (!isSafeRelativePath(p)) return void warnings.push(`${label} (${name.value}): 'path' must be a file inside the workspace, skipped.`);
    if (seen.has(name.value)) return void warnings.push(`${label}: ${name.value} is listed twice, skipped.`);
    seen.add(name.value);
    requests.push({ skill: name.value, path: p });
  });
  return { requests, warnings };
}

/**
 * The library fields from an agent's new SKILL.md. Frontmatter `name` is ignored (the staged
 * copy carries the directory slug, not the library name; the entry's `skill` decides), a
 * missing description leaves the current one alone, and the `# <name>` heading
 * agentSkillFile() adds is removed so it isn't stored twice. Throws on unclosed frontmatter.
 */
export function skillFieldsFromAgentFile(text: string, skillName: string): { description?: string; content: string } {
  const parsed = parseSkillFile(text);
  let content = parsed.content;
  const heading = `# ${skillName}`;
  if (content === heading) content = "";
  else if (content.startsWith(`${heading}\n`)) content = content.slice(heading.length).trim();
  return parsed.description ? { description: parsed.description, content } : { content };
}

/** The part of the "## Skills Library" section that explains SKILL_UPDATES_FILE. */
export function buildSkillUpdatesSection(): string {
  return `### Changing the Skills Library
When the user asks you to change a skill or add one to the Skills Library (and only then), you can do it from this task:
- Write the complete new SKILL.md somewhere in the workspace, e.g. copy the skill's file above to \`work/skills/<name>/SKILL.md\` and edit the copy. Keep the frontmatter \`description\` up to date (leave it out to keep the current one); the body replaces the skill's whole content.
- List it in \`${SKILL_UPDATES_FILE}\` at the workspace root: \`[{"skill": "<name as listed above>", "path": "work/skills/<name>/SKILL.md"}]\`. A name that isn't in the library creates a new skill (give it a description).
- Only the text changes: files attached to the skill stay as they are, and can't be added or removed this way (the user does that on the Skills page).
- It's applied once you finish successfully, so don't wait for it. Skills synced from a Git repository are read-only: change their SKILL.md in that repository instead (or tell the user).
- Say in your summary which skills you changed or added and what changed.`;
}
