import type { WorkloadManifest } from "../types";
import { FILE_OUTPUT_SYSTEM_PROMPT, RESULT_OUTPUT_SYSTEM_PROMPT } from "../shared-prompts";

/**
 * General: research, writing, data wrangling — anything that doesn't touch a repo. The
 * answer comes back inline (`result`) or as files (`file`). Core plugin — always on.
 */
export const generalManifest: WorkloadManifest = {
  id: "general",
  label: "General",
  icon: "Sparkles",
  description: "Research, writing and one-off jobs with no repository: answer inline or produce files.",
  version: "1.0.0",
  core: true,
  defaultEnabled: true,
  requires: [],
  descriptionPlaceholder: "Ask a question or describe the document(s) you want the agent to produce…",
  outputTypes: ["result", "file"],
  defaultOutputType: "result",
  repoMode: () => "hidden",
  sections: ["outputType", "attachments", "storageInput", "storageOutput", "team", "subtasks", "toolAccess", "connectors"],
  fields: [],
  storage: { inputs: true, output: true },
  systemPrompt: ({ outputType }) => (outputType === "file" ? FILE_OUTPUT_SYSTEM_PROMPT : RESULT_OUTPUT_SYSTEM_PROMPT),
};
