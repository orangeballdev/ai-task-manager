// Per-deliverable review: each file in a task's output manifest can be approved or have
// changes requested with a comment. Stored as JSON on Task.fileReviews. Pure, unit-tested;
// the mutation is reviewTaskFiles() in src/lib/task-actions.ts (UI route + MCP review_task).
import type { OutputManifest } from "./output-manifest";

export type FileReviewDecision = "approved" | "changes_requested";

export interface FileReviewEntry {
  decision: FileReviewDecision;
  comment?: string | null;
  at: string;
}

/** file path (relative to output/) → latest decision. */
export type FileReviewState = Record<string, FileReviewEntry>;

export function parseFileReviews(raw: string | null | undefined): FileReviewState {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: FileReviewState = {};
    for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
      const o = e as Partial<FileReviewEntry>;
      if (o && (o.decision === "approved" || o.decision === "changes_requested") && typeof o.at === "string") {
        out[k] = { decision: o.decision, comment: typeof o.comment === "string" ? o.comment : null, at: o.at };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export interface FileReviewInput {
  file: string;
  decision: FileReviewDecision;
  comment?: string | null;
}

export type FileReviewResult =
  | {
      ok: true;
      state: FileReviewState;
      /** Every deliverable approved → the task moves to Done. */
      allApproved: boolean;
      /** Files with changes requested in *this* call → the task is re-queued. */
      changes: { file: string; comment: string; producedBy: string | null }[];
    }
  | { ok: false; field: string; message: string };

/**
 * Applies a batch of per-file decisions. Every file must be in the manifest; "request
 * changes" needs a comment. A file's earlier decision is replaced by the new one.
 */
export function applyFileReviews(
  state: FileReviewState,
  manifest: OutputManifest | null,
  reviews: FileReviewInput[],
  now: Date,
): FileReviewResult {
  if (!manifest || manifest.deliverables.length === 0) {
    return { ok: false, field: "files", message: "This task has no deliverables manifest (output/manifest.json) to review file by file." };
  }
  if (!Array.isArray(reviews) || reviews.length === 0) return { ok: false, field: "files", message: "Pass at least one file decision." };
  const byFile = new Map(manifest.deliverables.map((d) => [d.file, d]));
  const next: FileReviewState = { ...state };
  const changes: { file: string; comment: string; producedBy: string | null }[] = [];
  for (const [i, r] of reviews.entries()) {
    const d = byFile.get(r?.file);
    if (!d) return { ok: false, field: `files[${i}].file`, message: `'${r?.file}' isn't a deliverable of this task.` };
    if (r.decision !== "approved" && r.decision !== "changes_requested") {
      return { ok: false, field: `files[${i}].decision`, message: "decision must be 'approved' or 'changes_requested'." };
    }
    const comment = typeof r.comment === "string" ? r.comment.trim() : "";
    if (r.decision === "changes_requested" && !comment) {
      return { ok: false, field: `files[${i}].comment`, message: `Describe the changes you want for ${r.file}.` };
    }
    next[d.file] = { decision: r.decision, comment: comment || null, at: now.toISOString() };
    if (r.decision === "changes_requested") changes.push({ file: d.file, comment, producedBy: d.producedBy ?? null });
  }
  const allApproved = manifest.deliverables.every((d) => next[d.file]?.decision === "approved");
  return { ok: true, state: next, allApproved, changes };
}

/** The context section a "request changes on files" re-run gets. */
export function fileChangesContext(changes: { file: string; comment: string }[]): string {
  return `## Requested changes to deliverables\nThe reviewer asked for changes to these files in \`output/\`. Revise only what's asked, writing each revised file under the same name (no version suffix; the earlier version is already saved), leave the other deliverables where they are, and update \`output/manifest.json\`.\n\n${changes
    .map((c) => `### ${c.file}\n${c.comment}`)
    .join("\n\n")}`;
}

/**
 * Which team stage to resume at for a set of change requests: the earliest producing
 * member (in roster order) among the files, or null when none is recorded.
 */
export function resumeStageForChanges(changes: { producedBy: string | null }[], roster: { name: string }[]): string | null {
  let best = -1;
  for (const c of changes) {
    if (!c.producedBy) continue;
    const i = roster.findIndex((m) => m.name.trim().toLowerCase() === c.producedBy!.trim().toLowerCase());
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  return best >= 0 ? roster[best].name : null;
}
