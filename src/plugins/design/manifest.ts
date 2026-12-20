import type { WorkloadManifest, WorkloadOptions } from "../types";
import { DESIGN_SYSTEM_PROMPT } from "./prompts";

export const DESIGN_FIDELITIES = [
  { value: "wireframe", label: "Wireframe" },
  { value: "hi-fi", label: "High fidelity" },
  { value: "prototype", label: "Interactive prototype" },
];

const FIDELITY_GUIDANCE: Record<string, string> = {
  wireframe: "Low-fidelity wireframes: greyscale boxes, real labels and layout, no styling polish. Focus on structure and flow.",
  "hi-fi": "High-fidelity mockups: final colours, typography, spacing and realistic content.",
  prototype: "An interactive prototype: high fidelity, and screens link to each other (buttons and nav navigate between the HTML files; simple JS for toggles, tabs and modals).",
};

function labelOf(list: { value: string; label: string }[], value: unknown): string | null {
  return list.find((o) => o.value === value)?.label ?? null;
}

/** The "### Design brief" user-prompt section. Empty for legacy tasks with no design fields. */
export function designBrief(options: WorkloadOptions): string {
  const lines: string[] = [];
  const fidelity = typeof options.fidelity === "string" ? options.fidelity : null;
  if (fidelity && FIDELITY_GUIDANCE[fidelity]) lines.push(`- Fidelity: ${labelOf(DESIGN_FIDELITIES, fidelity)} — ${FIDELITY_GUIDANCE[fidelity]}`);
  const variants = typeof options.variants === "number" ? options.variants : null;
  if (variants && variants > 1) {
    lines.push(`- Variants: produce ${variants} distinct design directions. Put each in its own folder (\`output/variant-1/\`, \`output/variant-2/\`, …) with its own \`index.html\`, and compare them in \`design-notes.md\`.`);
  }
  const brand = typeof options.brand === "string" ? options.brand.trim() : "";
  if (brand) lines.push(`- Brand / design system to follow:\n${brand.split("\n").map((l) => `  ${l}`).join("\n")}`);
  if (lines.length === 0) return "";
  return `### Design brief\n${lines.join("\n")}\n\n`;
}

/**
 * Design: polished, self-contained HTML mockups (or wireframes/prototypes) rendered live in
 * the Files viewer. A repo can be attached read-only so the design matches the existing UI;
 * it's never committed. Optional plugin, on by default (no extra dependencies).
 */
export const designManifest: WorkloadManifest = {
  id: "design",
  label: "Design",
  icon: "Palette",
  description: "App and UI design: wireframes, high-fidelity mockups and clickable prototypes as HTML.",
  version: "1.0.0",
  core: false,
  defaultEnabled: true,
  requires: [],
  descriptionPlaceholder: "Describe the app or UI you want designed (e.g. \"design me a habit-tracking app\")…",
  outputTypes: ["design"],
  defaultOutputType: "design",
  repoMode: () => "context",
  sections: ["outputType", "workloadFields", "repos", "attachments", "contextFiles", "team", "toolAccess", "connectors"],
  fields: [
    { key: "fidelity", label: "Fidelity", type: "select", options: DESIGN_FIDELITIES, default: "hi-fi" },
    { key: "variants", label: "Variants", type: "number", min: 1, max: 5, default: 1, help: "How many distinct design directions to explore." },
    {
      key: "brand",
      label: "Brand / design system",
      type: "textarea",
      maxLength: 4000,
      placeholder: "Colours, fonts, component library, links to a style guide… (attach screenshots below)",
    },
  ],
  systemPrompt: () => DESIGN_SYSTEM_PROMPT,
  promptSection: ({ options }) => designBrief(options),
  starterTeams: [
    {
      key: "design-v1",
      name: "Design",
      members: [
        {
          name: "Researcher",
          requiresApproval: true,
          instructions:
            "Read the brief, any attached references and (if a repo is attached) the existing UI. Write `work/brief.md`: the audience, the jobs to be done, the screens needed, constraints (platform, brand, accessibility) and 2–3 reference directions. Don't design anything yet. Finish with a short summary of the plan for approval.",
        },
        {
          name: "Designer",
          instructions:
            "Follow `work/brief.md` (and the approver's notes). Produce the requested fidelity and number of variants as self-contained HTML in `output/`, with an `index.html` overview and `design-notes.md`.",
        },
        {
          name: "Critic",
          instructions:
            "Review every screen in `output/` against the brief: accessibility (contrast, focus states, hit targets), consistency (spacing, type scale, components) and whether it answers the brief. Fix what you can directly in the files and list anything left in `design-notes.md` under \"Open issues\".",
        },
      ],
    },
  ],
  docsTopics: ["design-workflow"],
};
