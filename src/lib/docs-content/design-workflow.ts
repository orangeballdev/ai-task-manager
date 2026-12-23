// Content of the /docs/design-workflow page, shared with the MCP get_docs tool. Shown (and
// listed for MCP get_docs) only while the Design plugin is enabled — see
// src/plugins/design/manifest.ts `docsTopics` and src/lib/docs-content/index.ts.
import { absoluteLinks, mdDoc, mdList } from "./markdown";

export const DESIGN_WORKFLOW_DOC = {
  title: "Design workflow",
  intro:
    "The **Design** workload produces app and UI design work — wireframes, high-fidelity mockups and clickable " +
    "prototypes — as self-contained HTML, rendered live in the Files viewer rather than downloaded and opened " +
    "elsewhere. It's optional but on by default, and needs nothing extra from the worker.",

  creatingIntro: "Pick the **Design** workload on the new-task form, then:",
  creatingSteps: [
    "**Fidelity**: wireframe (greyscale structure, no polish), high fidelity (final colours/type/content) or an interactive prototype (screens linked by working nav, tabs and modals).",
    "**Variants**: 1–5 distinct directions, each in its own `output/variant-N/` folder with its own `index.html`, compared in `design-notes.md`.",
    "**Brand / design system**: colours, fonts, component library, a style guide link — free text folded into the prompt, alongside any screenshots you attach.",
    "**Repository (optional)**: attach a repo read-only so the design matches your existing UI. It's cloned for reference only — Design never commits or opens a PR.",
  ],
  creatingOutput:
    "The result is HTML (and `design-notes.md` explaining the choices) in the task's Files section — open `index.html` to view it like a page, not a static screenshot.",

  reviewIntro:
    "Review it like any other task: approve it, or request changes with feedback and the agent revises the same " +
    "files rather than starting over. Each round is saved as its own version (`v1`, `v2`, …) under the task in " +
    "[Files](/docs/files), with the same file names, so you can go back and compare.",
  reviewTeam:
    "Run through the starter team (below) and a Researcher stage pauses for your approval of the plan *before* " +
    "anything is designed, so you can redirect it early rather than after a full mockup is already built.",

  implementIntro:
    "Once a design task completes, its detail page offers **Implement this design**: it creates a new **Coding** " +
    "task, linked back to the design task (`sourceTaskId`, deliberately not a subtask — it doesn't count against " +
    "any subtask limit), with:",
  implementContents: [
    "The design files copied into the new task's workspace under `design/` (outside any repo, so they're never committed) and listed as context so they're inlined straight into the prompt.",
    "A description asking the agent to match the mockups' layout, components, copy and styling as closely as the existing codebase allows — reusing existing components and design tokens rather than copying the mockup's inline CSS.",
    "The original design brief, context, fidelity and brand notes carried forward as context.",
  ],
  implementNote:
    "Pick the repository to implement it in before running, if the design task itself had none attached.",

  teamIntro:
    "Turning the plugin on seeds a **Design** starter team (created once, on first enable): Researcher (writes a " +
    "brief and pauses for your approval) → Designer (produces the requested fidelity and variants) → Critic " +
    "(checks accessibility and consistency against the brief, fixing what it can directly).",
  teamNote:
    "A design task can also run as a single agent instead — a better fit for a small, well-specified mockup that " +
    "doesn't need a separate research or critique pass.",
};

export function designWorkflowDocsMarkdown(origin: string): string {
  const d = DESIGN_WORKFLOW_DOC;
  return absoluteLinks(
    mdDoc(
      `# ${d.title}`,
      d.intro,
      "## Creating a design task",
      d.creatingIntro,
      mdList(d.creatingSteps),
      d.creatingOutput,
      "## Reviewing the mockups",
      d.reviewIntro,
      d.reviewTeam,
      "## Implement this design",
      d.implementIntro,
      mdList(d.implementContents),
      d.implementNote,
      "## The starter team",
      d.teamIntro,
      d.teamNote,
    ),
    origin,
  );
}
