// "Implement this design": turns a completed design task into a pre-filled *coding* task.
// The design files are copied into the new task's workspace under `design/` by the worker
// (materializeSourceTaskFiles() in src/lib/design-handoff-runtime.ts) and listed as context
// files, so they're inlined into the prompt like any other context file.
//
// The two tasks are linked by `Task.sourceTaskId`, deliberately not `parentTaskId`: that
// relation means "subtask" and drives the subtask list, fan-out limits and inheritance,
// none of which apply to a hand-off. Pure, unit-tested.
import { isDesignOutput } from "./output-type";
import { DESIGN_FIDELITIES } from "../plugins/design/manifest";
import { parseStoredWorkloadOptions } from "./workloads";

/** Folder (relative to the workspace root) the source task's files are copied into. */
export const HANDOFF_DIR = "design";
/** Cap on files listed as inlined context (the rest are still copied to design/). */
const MAX_CONTEXT_FILES = 20;
const CONTEXT_EXTENSIONS = /\.(html?|md|css|svg|json|txt)$/i;

export interface HandoffSource {
  id: string;
  title: string;
  description: string;
  context: string | null;
  status: string;
  workload: string | null;
  outputType: string | null;
  workloadOptions: string | null;
  repos: { alias: string; url: string; branch: string | null }[];
}

export interface HandoffDraft {
  workload: "coding";
  outputType: "repository";
  title: string;
  description: string;
  context: string;
  repos: { alias: string; url: string; branch: string | null }[];
  contextFiles: { repoAlias: string; path: string }[];
  sourceTaskId: string;
}

export function isDesignTask(t: Pick<HandoffSource, "workload" | "outputType">): boolean {
  return t.workload === "design" || isDesignOutput(t.outputType);
}

export type HandoffPlan = { ok: true; draft: HandoffDraft } | { ok: false; message: string };

/**
 * Builds the coding task draft. `files` are the source task's output file paths (relative
 * to its output folder). Only completed design tasks can be handed off.
 */
export function buildDesignHandoff(source: HandoffSource, files: string[]): HandoffPlan {
  if (!isDesignTask(source)) return { ok: false, message: "Only design tasks can be implemented this way." };
  if (source.status !== "completed" && source.status !== "no_changes") {
    return { ok: false, message: "The design task hasn't completed yet." };
  }
  if (files.length === 0) return { ok: false, message: "The design task has no output files to implement." };
  const options = parseStoredWorkloadOptions(source.workloadOptions);
  const fidelity = DESIGN_FIDELITIES.find((o) => o.value === options.fidelity)?.label;
  const brand = typeof options.brand === "string" ? options.brand.trim() : "";

  const sorted = [...files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const contextFiles = sorted
    .filter((f) => CONTEXT_EXTENSIONS.test(f))
    .slice(0, MAX_CONTEXT_FILES)
    .map((f) => ({ repoAlias: "", path: `${HANDOFF_DIR}/${f}` }));

  const description = [
    `Implement the design produced by the design task "${source.title}" in this codebase.`,
    "",
    `The mockups are in \`${HANDOFF_DIR}/\` in your working directory (outside the repositories — don't commit them). Match their layout, components, copy and styling as closely as the existing code base allows, reusing existing components and design tokens rather than copying the mockup's inline CSS.${source.repos.length === 0 ? " Pick the repository to implement it in before running." : ""}`,
  ].join("\n");

  const contextParts = [
    `## Original design brief\n${source.description.trim()}`,
    source.context?.trim() ? `## Original context\n${source.context.trim()}` : null,
    fidelity ? `## Design parameters\n- Fidelity: ${fidelity}` : null,
    brand ? `## Brand / design system\n${brand}` : null,
    `## Design files\nAll files from the design task are in \`${HANDOFF_DIR}/\`:\n${sorted.map((f) => `- ${HANDOFF_DIR}/${f}`).join("\n")}`,
  ].filter(Boolean);

  return {
    ok: true,
    draft: {
      workload: "coding",
      outputType: "repository",
      title: `Implement design: ${source.title}`.slice(0, 120),
      description,
      context: contextParts.join("\n\n"),
      repos: source.repos.map((r) => ({ alias: r.alias, url: r.url, branch: r.branch })),
      contextFiles,
      sourceTaskId: source.id,
    },
  };
}

/** design-notes.md and index.html first — they describe the rest. */
function rank(f: string): number {
  const name = f.split("/").pop()!.toLowerCase();
  if (name === "design-notes.md") return 0;
  if (name === "index.html") return 1;
  return 2;
}
