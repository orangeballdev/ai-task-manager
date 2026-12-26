// Suggested tasks — pure rules for task proposals: the to-dos an agent's cycle proposes
// (src/lib/agents-store.ts) for the agent's Approvals tab. Sizes and categories, the
// dismiss reason and what an accepted proposal becomes. Unit-tested in
// src/lib/__tests__/task-suggestions.test.ts. The DB side and the service layer shared by the
// tab, /api/v1/task-proposals and the MCP tools live in task-suggestions-store.ts.
//
// Saved repositories used to be scanned on a schedule for proposals; that per-repo scan is gone
// (proposing work is an agent's job). Proposals those scans left behind (TaskProposal.scanId set)
// can still be accepted or dismissed.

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

export const PROPOSAL_STATUSES = ["pending", "revising", "accepted", "dismissed"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export const PROPOSAL_VIEWS = [...PROPOSAL_STATUSES, "all"] as const;
export type ProposalView = (typeof PROPOSAL_VIEWS)[number];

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

/** A dismiss reason as stored: trimmed, single-spaced, clipped; empty → null. */
export function normalizeDismissReason(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t ? clip(t, MAX_DISMISS_REASON_CHARS) : null;
}

/**
 * Quick reasons offered when dismissing a proposal (Approvals tab). Stored as plain
 * text in `dismissReason` ("Wrong topic", or "Wrong topic: <free text>") so the REST API and
 * MCP (which take a free-text `reason`) keep working, and the agent reads them like any reason.
 */
export const DISMISS_QUICK_REASONS = ["Wrong topic", "Not worth it", "Already done", "Wrong timing"] as const;
export type DismissQuickReason = (typeof DISMISS_QUICK_REASONS)[number];

/** The reason to send for a quick reason and/or free text (null = no reason; dismissing stays one click). */
export function composeDismissReason(quick: string | null | undefined, text: string | null | undefined): string | null {
  const q = quick && (DISMISS_QUICK_REASONS as readonly string[]).includes(quick) ? quick : null;
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (q && t) return normalizeDismissReason(t.toLowerCase().startsWith(q.toLowerCase()) ? t : `${q}: ${t}`);
  return normalizeDismissReason(q ?? t);
}

/**
 * Splits a stored reason back into its quick reason (if it starts with one) and the rest.
 * Reasons saved before the separator became ": " use " — ", so both are read.
 */
export function splitDismissReason(reason: string | null | undefined): { quick: DismissQuickReason | null; text: string } {
  const r = (reason ?? "").trim();
  const quick = DISMISS_QUICK_REASONS.find((q) => r === q || r.startsWith(`${q}: `) || r.startsWith(`${q} — `)) ?? null;
  return { quick, text: quick ? r.slice(quick.length).replace(/^(?:: | — )/, "").trim() : r };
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

/**
 * A task an agent planned but may not create itself (Agent.requireTaskApproval), stored on its
 * proposal (TaskProposal.taskPlan) so approving creates exactly the task that was planned.
 */
export interface TaskPlan {
  repos: { url: string; alias: string }[];
  context: string;
  /** The proposal whose task must finish first. */
  dependsOnProposalId: string | null;
}

export function serializeTaskPlan(plan: TaskPlan): string {
  return JSON.stringify(plan);
}

/** The stored plan, or null for an ordinary proposal (or an unreadable value). */
export function parseTaskPlan(raw: string | null | undefined): TaskPlan | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Partial<TaskPlan> | null;
    if (!d || !Array.isArray(d.repos)) return null;
    return {
      repos: d.repos.filter((r) => r && typeof r.url === "string" && typeof r.alias === "string"),
      context: typeof d.context === "string" ? d.context : "",
      dependsOnProposalId: typeof d.dependsOnProposalId === "string" ? d.dependsOnProposalId : null,
    };
  } catch {
    return null;
  }
}

/** The context an accepted task carries: why it was suggested (not shown as instructions). */
export function acceptedTaskContext(p: { rationale: string; category: string; size: string; agentId?: string | null }): string | null {
  const why = p.rationale.trim();
  if (!why) return null;
  return `Suggested ${p.agentId ? "by an agent" : "by a repository scan"} (${PROPOSAL_CATEGORY_LABELS[normalizeCategory(p.category)]}, size ${p.size.toUpperCase()}). Why it's worth doing: ${why}`;
}
