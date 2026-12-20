import type { WorkloadManifest } from "../types";
import {
  CODING_SYSTEM_PROMPT,
  FILE_OUTPUT_SYSTEM_PROMPT,
  GENERAL_SYSTEM_PROMPT,
  RESULT_OUTPUT_SYSTEM_PROMPT,
} from "../shared-prompts";

/**
 * Coding: an agent works in Git repositories and commits, pushes and opens PRs. It can
 * also answer inline (`result`) or write files (`file`) with the repos as read-only
 * context. Core plugin — always on.
 */
export const codingManifest: WorkloadManifest = {
  id: "coding",
  label: "Coding",
  icon: "Code2",
  description: "Work in Git repositories: change code, commit, push and open pull requests.",
  version: "1.0.0",
  core: true,
  defaultEnabled: true,
  requires: [],
  descriptionPlaceholder: "What should the agent do?",
  outputTypes: ["repository", "file", "result"],
  defaultOutputType: "repository",
  repoMode: (outputType) => (outputType === "repository" ? "required" : "context"),
  sections: ["outputType", "repos", "gitMode", "attachments", "contextFiles", "team", "subtasks", "toolAccess", "connectors", "validationTask"],
  fields: [],
  systemPrompt: ({ outputType, hasRepos }) =>
    outputType === "result"
      ? RESULT_OUTPUT_SYSTEM_PROMPT
      : outputType === "file"
        ? FILE_OUTPUT_SYSTEM_PROMPT
        : hasRepos
          ? CODING_SYSTEM_PROMPT
          : GENERAL_SYSTEM_PROMPT,
};
