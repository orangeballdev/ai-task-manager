// Task proposals from a chat model — what the Slack integration (src/integrations/slack.ts,
// src/lib/slack-proposal.ts) parses out of a `propose_task` tool call before showing the
// user a form, plus the small helpers the Slack and repository chats share.
//
// The in-app chat that creates tasks is the platform assistant (src/lib/assistant.ts),
// which creates tasks through tool calls instead of proposing them.
import { writeFileSync, mkdirSync, existsSync } from "fs";
import { normalizeMaxRuns } from "@/lib/max-runs";
import { isKnownWorkload } from "@/plugins/registry";

/** Minimal shape needed to describe a workload to the assistant/tool schema. */
export interface WorkloadSummary {
  id: string;
  label: string;
  description: string;
}

/**
 * Describes only the enabled workloads and the `workload` field, so the assistant never
 * offers a plugin that's switched off in Settings → Plugins. Omitted (or just the two
 * core plugins) → no section at all, since "coding" stays the implicit default exactly
 * like before workloads existed.
 */
export function workloadGuidance(enabledWorkloads?: WorkloadSummary[]): string {
  if (!enabledWorkloads || enabledWorkloads.length <= 1) return "";
  const list = enabledWorkloads.map((w) => `- **"${w.id}"** (${w.label}) — ${w.description}`).join("\n");
  return `\n\n---\n\n## Workload\n\nEvery task also has a \`workload\` picking which kind of agent runs it. Include it in propose_task whenever it's clearly not the default ("coding"); omit it to leave the default:\n${list}`;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ProposedRepo {
  url: string;
  branch?: string;
}

export interface ProposedTask {
  title: string;
  description: string;
  context?: string;
  repos?: ProposedRepo[];
  targetBranch?: string;
  pushToMain?: boolean;
  createPR?: boolean;
  scheduledFor?: string;
  isRecurring?: boolean;
  cronExpression?: string;
  /** Max number of scheduled runs for a recurring task. Omitted/null means unlimited. */
  maxRuns?: number | null;
  /**
   * How the task's result is delivered:
   * - "repository" (default): the agent writes code and pushes commits/PRs
   * - "file": the agent writes documents/files into the Files section
   * - "design": the agent produces interactive HTML app/UI design mockups
   */
  outputType?: "repository" | "file" | "design" | "result";
  /**
   * Which workload plugin runs the task ("coding", "general", "design", "video", …).
   * Omitted → the create path's usual default (the repo's default, else inferred from
   * outputType/repos). A disabled plugin is rejected by resolveTaskWorkload() at creation,
   * not here — this type only carries what the model proposed.
   */
  workload?: string;
}

export function normalizeGitUrl(url: string): string {
  const trimmed = url.trim();
  return trimmed.endsWith(".git") ? trimmed : `${trimmed}.git`;
}

export function normalizeProposedTask(input: Record<string, unknown>): ProposedTask {
  if (Array.isArray(input.repos)) {
    input.repos = (input.repos as (string | ProposedRepo)[]).map((r) => {
      if (typeof r === "string") return { url: normalizeGitUrl(r) };
      return { ...r, url: normalizeGitUrl(r.url) };
    });
  }
  // Only accept the known output types; anything else falls back to the default.
  if (input.outputType !== "file" && input.outputType !== "design" && input.outputType !== "result") {
    delete input.outputType;
  }
  // Drop an unknown workload id (model hallucination, or a plugin removed since) rather
  // than pass it through to the create path, which would reject the whole proposal for a
  // field the user never got to see or correct. A disabled-but-known plugin is still
  // caught later, by resolveTaskWorkload() at creation time.
  if (input.workload !== undefined && !isKnownWorkload(input.workload)) {
    delete input.workload;
  }
  // The model can emit maxRuns as a string ("5") or a nonsense value — normalize it down
  // to a positive integer, or null for the unlimited default.
  if ("maxRuns" in input) {
    input.maxRuns = normalizeMaxRuns(input.maxRuns);
  }
  return input as unknown as ProposedTask;
}

export function writeCliCredentials(configDir: string, credentialsJson: string) {
  try {
    if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
    writeFileSync(`${configDir}/.credentials.json`, credentialsJson, { encoding: "utf8", mode: 0o600 });
  } catch { /* non-fatal */ }
}
