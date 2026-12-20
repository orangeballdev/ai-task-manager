// Suggested tasks — pure rules: the scan agent's instructions, parsing its proposals file, and
// de-duplicating proposals against open tasks and earlier proposals. Unit-tested in
// src/lib/__tests__/task-suggestions.test.ts. The DB side and the service layer shared by the
// Suggested page, /api/v1/task-proposals and the MCP tools live in task-suggestions-store.ts;
// the schedule maths in task-suggestions-schedule.ts.
import { keywords, lessonSimilarity } from "./repo-memory";

/** Default scan schedule for an opted-in repo: every Monday at 06:00 (worker time). */
export const DEFAULT_SUGGESTIONS_SCHEDULE = "0 6 * * 1";
/** Default and maximum number of proposals one scan may add. */
export const DEFAULT_SUGGESTIONS_MAX_PROPOSALS = 5;
export const MAX_SUGGESTIONS_MAX_PROPOSALS = 20;

/** File the scan agent writes at its workspace root (outside every repo, so never committed). */
export const SUGGESTIONS_FILE = ".task-suggestions.json";
/** Label on the scan run's own task, so it's easy to find on the board and in stats. */
export const SCAN_TASK_LABEL = "suggestion-scan";

export const PROPOSAL_SIZES = ["xs", "s", "m", "l"] as const;
export type ProposalSize = (typeof PROPOSAL_SIZES)[number];
export const PROPOSAL_SIZE_LABELS: Record<ProposalSize, string> = {
  xs: "XS · minutes",
  s: "S · under an hour",
  m: "M · a few hours",
  l: "L · a day or more",
};

export const PROPOSAL_CATEGORIES = ["todo", "dependencies", "tests", "bug", "security", "dead_code", "docs", "ux", "other"] as const;
export type ProposalCategory = (typeof PROPOSAL_CATEGORIES)[number];
export const PROPOSAL_CATEGORY_LABELS: Record<ProposalCategory, string> = {
  todo: "TODO / FIXME",
  dependencies: "Dependencies",
  tests: "Tests",
  bug: "Bug",
  security: "Security",
  dead_code: "Dead code",
  docs: "Docs",
  ux: "UX",
  other: "Other",
};

export const PROPOSAL_STATUSES = ["pending", "accepted", "dismissed"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export const PROPOSAL_VIEWS = [...PROPOSAL_STATUSES, "all"] as const;
export type ProposalView = (typeof PROPOSAL_VIEWS)[number];

/** A dismissed proposal keeps blocking look-alikes for this long. */
export const DISMISSED_LOOKBACK_DAYS = 90;
/** Done tasks finished this recently still count as "already done" for de-duplication. */
export const RECENTLY_DONE_DAYS = 30;
/** At most this many known items are listed in the scan prompt (the server still checks all). */
export const MAX_PROMPT_KNOWN_ITEMS = 80;

export const MAX_TITLE_CHARS = 120;
export const MAX_DESCRIPTION_CHARS = 4000;
export const MAX_RATIONALE_CHARS = 600;
export const MAX_DISMISS_REASON_CHARS = 300;

export function isProposalSize(v: unknown): v is ProposalSize {
  return typeof v === "string" && (PROPOSAL_SIZES as readonly string[]).includes(v);
}

export function isProposalCategory(v: unknown): v is ProposalCategory {
  return typeof v === "string" && (PROPOSAL_CATEGORIES as readonly string[]).includes(v);
}

export function isProposalView(v: unknown): v is ProposalView {
  return typeof v === "string" && (PROPOSAL_VIEWS as readonly string[]).includes(v);
}

/** Loose size words the agent may use ("small", "medium", "S", "1h") → a size. */
export function normalizeSize(v: unknown): ProposalSize {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (isProposalSize(s)) return s;
  if (/^(x-?small|tiny|trivial)/.test(s)) return "xs";
  if (/^(small|minor)/.test(s)) return "s";
  if (/^(medium|moderate|mid)/.test(s)) return "m";
  if (/^(large|big|x-?large|xl|huge)/.test(s)) return "l";
  return "s";
}

const CATEGORY_ALIASES: Record<string, ProposalCategory> = {
  fixme: "todo", todos: "todo", hack: "todo",
  dependency: "dependencies", deps: "dependencies", deprecated: "dependencies", outdated: "dependencies", upgrade: "dependencies",
  test: "tests", testing: "tests", coverage: "tests",
  bugs: "bug", fix: "bug", correctness: "bug",
  vulnerability: "security", vuln: "security",
  "dead-code": "dead_code", deadcode: "dead_code", cleanup: "dead_code", unused: "dead_code",
  documentation: "docs", doc: "docs", readme: "docs",
  ui: "ux", usability: "ux", accessibility: "ux", a11y: "ux",
};

export function normalizeCategory(v: unknown): ProposalCategory {
  const s = typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, "_") : "";
  if (isProposalCategory(s)) return s;
  return CATEGORY_ALIASES[s] ?? CATEGORY_ALIASES[s.replace(/_/g, "-")] ?? "other";
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export interface ProposalCandidate {
  title: string;
  description: string;
  rationale: string;
  size: ProposalSize;
  category: ProposalCategory;
}

/**
 * Parse the agent's proposals file: a JSON array (or `{ proposals: [...] }`) of objects with
 * title, description, rationale, size and category. Entries without a title or description are
 * skipped; overlong text is clipped; unknown sizes/categories fall back to "s"/"other". Returns
 * null when the text isn't JSON of that shape at all.
 */
export function parseProposalsFile(raw: string): ProposalCandidate[] | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray((data as { proposals?: unknown }).proposals)) {
    data = (data as { proposals: unknown[] }).proposals;
  }
  if (!Array.isArray(data)) return null;
  const out: ProposalCandidate[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const title = typeof e.title === "string" ? clip(e.title.replace(/\s+/g, " "), MAX_TITLE_CHARS) : "";
    const description = typeof e.description === "string" ? clip(e.description, MAX_DESCRIPTION_CHARS) : "";
    if (!title || !description) continue;
    const rationaleRaw = typeof e.rationale === "string" ? e.rationale : typeof e.why === "string" ? e.why : "";
    out.push({
      title,
      description,
      rationale: clip(rationaleRaw, MAX_RATIONALE_CHARS),
      size: normalizeSize(e.size ?? e.effort),
      category: normalizeCategory(e.category),
    });
  }
  return out;
}

/** Something a new proposal must not repeat. */
export interface KnownItem {
  kind: "task" | "pending" | "accepted" | "dismissed";
  title: string;
  description?: string | null;
  /** Dismissed proposals: why the user said no. */
  reason?: string | null;
}

function normalizedTitle(t: string): string {
  return t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Similarity thresholds — titles carry most of the signal; descriptions catch reworded titles. */
export const TITLE_DUPLICATE_SIMILARITY = 0.6;
export const TITLE_RELATED_SIMILARITY = 0.35;
export const DESCRIPTION_RELATED_SIMILARITY = 0.45;
export const DESCRIPTION_DUPLICATE_SIMILARITY = 0.6;
/** Descriptions with fewer keywords than this are too short to judge on their own. */
const MIN_DESCRIPTION_KEYWORDS = 5;

/**
 * Whether a candidate is the same piece of work as a known item: the same normalised title, a
 * close title (keyword Jaccard ≥ 0.6), a related title (≥ 0.35) with a related description
 * (≥ 0.45), or — for a reworded title — a close description on its own (≥ 0.6, both at least
 * five keywords long). Descriptions are compared on their first 600 characters.
 */
export function isDuplicateProposal(candidate: Pick<ProposalCandidate, "title" | "description">, known: Pick<KnownItem, "title" | "description">): boolean {
  const a = normalizedTitle(candidate.title);
  const b = normalizedTitle(known.title);
  if (a && a === b) return true;
  const titleSim = lessonSimilarity(candidate.title, known.title);
  if (titleSim >= TITLE_DUPLICATE_SIMILARITY) return true;
  if (!known.description) return false;
  const da = candidate.description.slice(0, 600);
  const db = known.description.slice(0, 600);
  const descSim = lessonSimilarity(da, db);
  if (titleSim >= TITLE_RELATED_SIMILARITY && descSim >= DESCRIPTION_RELATED_SIMILARITY) return true;
  return descSim >= DESCRIPTION_DUPLICATE_SIMILARITY && keywords(da).size >= MIN_DESCRIPTION_KEYWORDS && keywords(db).size >= MIN_DESCRIPTION_KEYWORDS;
}

export interface DedupeResult {
  kept: ProposalCandidate[];
  duplicates: { candidate: ProposalCandidate; matched: KnownItem | ProposalCandidate; kind: KnownItem["kind"] | "batch" }[];
  /** Unique candidates beyond the cap. */
  overCap: number;
}

/**
 * The server-side de-duplication every scan's output goes through, whatever the agent was told:
 * drops candidates matching an open/recent task, a pending or accepted proposal, a recently
 * dismissed one, or an earlier candidate of the same batch; then keeps at most `max`.
 */
export function dedupeProposals(candidates: ProposalCandidate[], known: KnownItem[], max: number): DedupeResult {
  const kept: ProposalCandidate[] = [];
  const duplicates: DedupeResult["duplicates"] = [];
  let overCap = 0;
  for (const c of candidates) {
    const hit = known.find((k) => isDuplicateProposal(c, k));
    if (hit) {
      duplicates.push({ candidate: c, matched: hit, kind: hit.kind });
      continue;
    }
    const twin = kept.find((k) => isDuplicateProposal(c, k));
    if (twin) {
      duplicates.push({ candidate: c, matched: twin, kind: "batch" });
      continue;
    }
    if (kept.length >= max) {
      overCap++;
      continue;
    }
    kept.push(c);
  }
  return { kept, duplicates, overCap };
}

/** A dismiss reason as stored: trimmed, single-spaced, clipped; empty → null. */
export function normalizeDismissReason(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t ? clip(t, MAX_DISMISS_REASON_CHARS) : null;
}

/** The title + description an accepted proposal becomes, after the user's optional edits. */
export function acceptedTaskText(
  proposal: { title: string; description: string },
  edits: { title?: unknown; description?: unknown },
): { ok: true; title: string; description: string } | { ok: false; message: string } {
  if (edits.title !== undefined && edits.title !== null && typeof edits.title !== "string") return { ok: false, message: "'title' must be a string." };
  if (edits.description !== undefined && edits.description !== null && typeof edits.description !== "string") {
    return { ok: false, message: "'description' must be a string." };
  }
  const title = typeof edits.title === "string" && edits.title.trim() ? clip(edits.title.replace(/\s+/g, " "), 200) : proposal.title;
  const description = typeof edits.description === "string" ? edits.description.trim() : proposal.description;
  if (!description) return { ok: false, message: "'description' can't be empty." };
  return { ok: true, title, description };
}

/** The context an accepted task carries: why it was suggested (not shown as instructions). */
export function acceptedTaskContext(p: { rationale: string; category: string; size: string }): string | null {
  const why = p.rationale.trim();
  if (!why) return null;
  return `Suggested by a repository scan (${PROPOSAL_CATEGORY_LABELS[normalizeCategory(p.category)]}, size ${p.size.toUpperCase()}). Why it's worth doing: ${why}`;
}

const KIND_LABELS: Record<KnownItem["kind"], string> = {
  task: "already a task",
  pending: "already proposed, awaiting a decision",
  accepted: "already proposed and accepted",
  dismissed: "proposed before and dismissed by the user",
};

/**
 * The scan task's description: the agent's instructions. Read-only (the task's output type is
 * "result", so the worker never commits or pushes either), writes its proposals to
 * {@link SUGGESTIONS_FILE}.
 */
export function buildScanDescription(input: { alias: string; maxProposals: number }): string {
  const n = input.maxProposals;
  return [
    `Scan the repository "${input.alias}" and propose up to ${n} worthwhile to-do task${n === 1 ? "" : "s"} for it.`,
    "",
    "This is a read-only scan: do NOT edit, create or delete files in the repository, and do NOT commit, push or open pull requests. You may read files, search the code and run read-only commands (listing dependencies, `npm outdated`, running the existing test suite, linters in check mode) when they help you judge.",
    "",
    "Look for work that is clearly worth doing, for example:",
    "- TODO / FIXME / HACK comments that describe real, still-relevant work",
    "- outdated or deprecated dependencies (and deprecated API usage)",
    "- missing or failing tests for important code",
    "- obvious bugs",
    "- security issues (injection, secrets in code, unsafe defaults, vulnerable packages)",
    "- dead or duplicated code that can be removed",
    "- missing or out-of-date docs (README, setup steps, public APIs)",
    "- small UX improvements",
    "",
    "Prefer a few high-value, concrete, well-scoped proposals over many vague ones. Skip anything listed under \"Already known\" in the context, and anything similar to it. Fewer than the maximum — even none — is fine when there's nothing worth proposing.",
    "",
    `When you're done, write the proposals as a JSON array to \`${SUGGESTIONS_FILE}\` at the workspace root (the current working directory — outside every repository folder, so it is never committed). Each entry:`,
    "```json",
    JSON.stringify(
      [
        {
          title: "Short imperative title (≤ 80 chars)",
          description: "Self-contained instructions for the agent who will do the work: what to change, where (file paths), and how to verify it. Assume they haven't seen this scan.",
          rationale: "One or two sentences on why it's worth doing (impact, risk, evidence such as the file:line you saw).",
          size: "xs | s | m | l",
          category: PROPOSAL_CATEGORIES.join(" | "),
        },
      ],
      null,
      2,
    ),
    "```",
    "Write `[]` when there is nothing worth proposing. Then finish with a one-paragraph summary of what you looked at and what you proposed.",
  ].join("\n");
}

/** The scan task's context: everything already known, so the agent doesn't repeat it. */
export function buildScanContext(known: KnownItem[]): string | null {
  if (known.length === 0) return null;
  // Open work first, then pending/accepted proposals, then dismissals (with reasons).
  const order: KnownItem["kind"][] = ["task", "pending", "accepted", "dismissed"];
  const sorted = [...known].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)).slice(0, MAX_PROMPT_KNOWN_ITEMS);
  const lines = sorted.map((k) => {
    const reason = k.kind === "dismissed" && k.reason ? ` — the user said: "${clip(k.reason, 160)}"` : "";
    return `- ${clip(k.title, 140)} (${KIND_LABELS[k.kind]})${reason}`;
  });
  const more = known.length > sorted.length ? [`- …and ${known.length - sorted.length} more`] : [];
  return [
    "## Already known (do not propose these again, or anything similar)",
    "",
    ...lines,
    ...more,
    "",
    "Where the user dismissed a proposal with a reason, avoid proposals the same reason would rule out.",
  ].join("\n");
}
