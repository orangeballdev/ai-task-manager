/**
 * Repo memory — background lesson extraction. Called at the three review moments
 * ({@link planExtraction}): changes requested, approved after changes, fixed after a failure.
 * Fire-and-forget: {@link triggerMemoryExtraction} returns immediately and nothing it does can
 * fail or slow the review action or the next run. One call per moment, on the provider family's
 * light ("fast") model, with a capped input (feedback + PR summary + short diff stat — never logs).
 * Its tokens and cost are added to the task's memoryExtraction* fields, apart from the run's own.
 */
import { sandboxCommand, spawnAgent } from "./agent-sandbox-runtime";
import { agentBaseEnv } from "./agent-env";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { execFile } from "child_process";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { prisma } from "./db";
import { getProvider } from "./smart-provider";
import { lightHelperModel } from "./smart-model";
import { assistantRequestOptions, replyText } from "./anthropic-reply";
import { runCodexText } from "./providers/codex-exec";
import { claudeCliText, llmCallStorage, reportAnthropicUsage, reportOpenAIUsage, reportTextPrompt } from "./llm-usage-context";
import { traceLlmCall } from "./gen-ai-otel";
import { claudeEntrypointEnv } from "./claude-entrypoint";
import { usageCost } from "./token-cost";
import { parseCustomPricing } from "./custom-pricing";
import { getRepoDest } from "./workspace";
import type { GenAiUsage } from "./gen-ai-telemetry";
import {
  EXTRACTION_SYSTEM_PROMPT,
  buildExtractionInput,
  parseExtractionReply,
  planExtraction,
  type ExtractionEventInput,
  type ExtractionTrigger,
} from "./repo-memory";
import { memoryEnabledRepoKeys, saveExtractedLessons } from "./repo-memory-store";

/** Reply cap: three one-line lessons as JSON fit comfortably. */
const DEFAULT_MAX_OUTPUT_TOKENS = 300;
const CLI_TIMEOUT_MS = 90_000;

export type MemoryEvent =
  | { kind: "changes_requested"; feedback: string; /** The task before the change request rewrote its description. */ previous?: { title: string; prSummary: string | null } }
  | { kind: "approved"; feedback?: string | null }
  | { kind: "completed" };

// One extraction per task+trigger at a time (a double-clicked approve shouldn't pay twice).
const inFlight = new Set<string>();

/**
 * Plans and (if it qualifies) runs one extraction in the background. Never throws, never awaited
 * by callers. Pass the task's pre-event `failedAttempts` for a completion.
 */
export function triggerMemoryExtraction(taskId: string, event: MemoryEvent, extra: { failedAttempts?: number } = {}): void {
  void runExtraction(taskId, event, extra).catch((err) => {
    console.error(`Repo memory extraction for task ${taskId} failed (non-fatal):`, err);
  });
}

async function runExtraction(taskId: string, event: MemoryEvent, extra: { failedAttempts?: number }): Promise<void> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true, title: true, description: true, prSummary: true, reviewOnly: true, failedAttempts: true,
      changeRequestCount: true, aiProviderId: true, useSmartProvider: true, branchName: true,
      repos: { select: { url: true, alias: true, branch: true } },
    },
  });
  if (!task) return;
  const input: ExtractionEventInput = {
    kind: event.kind,
    feedback: event.kind === "completed" ? null : event.feedback,
    // requestTaskChanges() has already counted this request, so "after changes" means ≥ 1 before.
    changeRequestCount: task.changeRequestCount,
    failedAttempts: extra.failedAttempts ?? task.failedAttempts,
    reviewOnly: task.reviewOnly,
    hasRepos: task.repos.length > 0,
  };
  const trigger = planExtraction(input);
  if (!trigger) return;
  const keys = await memoryEnabledRepoKeys(task.repos.map((r: { url: string }) => r.url));
  if (keys.length === 0) return;

  const lockKey = `${taskId}:${trigger}`;
  if (inFlight.has(lockKey)) return;
  inFlight.add(lockKey);
  try {
    const userMessage = buildExtractionInput({
      trigger,
      title: event.kind === "changes_requested" && event.previous ? event.previous.title : task.title,
      feedback: event.kind === "approved"
        // Approved after changes: the last change request (now the task's description) is the signal.
        ? [task.description, event.feedback].filter(Boolean).join("\n\n")
        : event.kind === "changes_requested" ? event.feedback : null,
      prSummary: (event.kind === "changes_requested" ? event.previous?.prSummary : null) ?? task.prSummary,
      diffStat: await diffStat(task.id, task.repos),
      errors: trigger === "fixed_after_failure" ? await recentErrors(task.id) : null,
    });
    const result = await callFastModel(userMessage, task.aiProviderId, task.useSmartProvider, { system: EXTRACTION_SYSTEM_PROMPT, feature: "repo-memory-extract" });
    if (!result) return;
    const lessons = parseExtractionReply(result.text);

    // Read-modify-write rather than `increment`: SQLite keeps NULL + n as NULL.
    const cur = await prisma.task.findUnique({
      where: { id: taskId },
      select: { memoryExtractionInputTokens: true, memoryExtractionOutputTokens: true, memoryExtractionCost: true },
    });
    const inputTokens = (result.usage.inputTokens ?? 0) + (result.usage.cacheReadTokens ?? 0) + (result.usage.cacheCreationTokens ?? 0);
    await prisma.task.update({
      where: { id: taskId },
      data: {
        memoryExtractionInputTokens: (cur?.memoryExtractionInputTokens ?? 0) + inputTokens,
        memoryExtractionOutputTokens: (cur?.memoryExtractionOutputTokens ?? 0) + (result.usage.outputTokens ?? 0),
        ...(result.cost != null && { memoryExtractionCost: (cur?.memoryExtractionCost ?? 0) + result.cost }),
      },
    });

    const added: string[] = [];
    const merged: string[] = [];
    for (const key of keys) {
      const r = await saveExtractedLessons(key, lessons, taskId);
      added.push(...r.added);
      merged.push(...r.merged);
    }
    const tokens = inputTokens + (result.usage.outputTokens ?? 0);
    await prisma.taskLog.create({
      data: {
        taskId,
        level: "system",
        content: `Repo memory: ${triggerLabel(trigger)} → ${lessons.length ? `learned ${added.length} new, reinforced ${merged.length} lesson(s)` : "nothing reusable"} (${result.model}, ${tokens} tokens${result.cost != null ? `, $${result.cost.toFixed(4)}` : ""})${added.length + merged.length ? ` [${[...added, ...merged].join(", ")}]` : ""}`,
      },
    });
  } finally {
    inFlight.delete(lockKey);
  }
}

function triggerLabel(t: ExtractionTrigger): string {
  return t === "changes_requested" ? "review requested changes" : t === "approved_after_changes" ? "approved after changes" : "fixed after a failed run";
}

/** `git diff --stat` of the task's work, best-effort and short (≤ ~12 lines per repo). */
async function diffStat(taskId: string, repos: { alias: string; branch: string | null }[]): Promise<string | null> {
  const parts: string[] = [];
  for (const r of repos.slice(0, 3)) {
    const dest = getRepoDest(taskId, r.alias);
    if (!existsSync(dest)) continue;
    const base = r.branch ? `origin/${r.branch}` : "origin/HEAD";
    const out = await new Promise<string>((resolve) => {
      const env = agentBaseEnv();
      const command = sandboxCommand("git", ["diff", "--stat=80", "--stat-count=10", `${base}...HEAD`], { env, cwd: dest });
      execFile(...command, { cwd: dest, env, timeout: 3000, maxBuffer: 64 * 1024 }, (err, stdout) => {
        resolve(err ? "" : stdout.trim());
      });
    });
    if (out) parts.push(repos.length > 1 ? `${r.alias}:\n${out}` : out);
  }
  return parts.length ? parts.join("\n") : null;
}

/** The last few error lines of the task's runs (for "fixed after failure"), each clipped. */
async function recentErrors(taskId: string): Promise<string | null> {
  const rows = await prisma.taskLog.findMany({
    where: { taskId, level: "error" },
    orderBy: { createdAt: "desc" },
    take: 4,
    select: { content: true },
  });
  if (rows.length === 0) return null;
  return rows.reverse().map((r: { content: string }) => r.content.replace(/\s+/g, " ").slice(0, 160)).join("\n");
}

export interface ModelResult { text: string; usage: GenAiUsage; model: string; cost: number | null }

/**
 * One call on the light model of the task's provider (or the default one). Null when none is
 * usable. Shared by repo-memory and user-preference extraction (src/lib/user-preferences-runtime.ts).
 */
export async function callFastModel(
  userMessage: string,
  aiProviderId: string | null,
  useSmartProvider: boolean,
  opts: { system: string; feature: string; maxOutputTokens?: number; tier?: "light" | "strong" },
): Promise<ModelResult | null> {
  const system = opts.system;
  const maxTokens = opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const { provider } = await getProvider({ explicitProviderId: aiProviderId, useSmartProvider });
  if (!provider) return null;
  // "strong": the connection's strong-tier model (its tier mapping, else its default model) — the
  // agent self-review rewrites instructions, which the light model does poorly.
  const model = opts.tier === "strong"
    ? (await import("./model-tiers")).effectiveTierModels(provider).map.strong ?? provider.model ?? lightHelperModel(provider.type, provider.model)
    : lightHelperModel(provider.type, provider.model);
  let usage: GenAiUsage = {};
  const text = await traceLlmCall({ feature: opts.feature, provider, model }, async () => {
    reportTextPrompt(system, userMessage);
    let reply: string;
    if (provider.type === "api") {
      const apiKey = provider.apiKey || process.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error("No API key configured for this provider.");
      const client = new Anthropic({ apiKey, ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}) });
      const response = await client.messages.create({
        model,
        ...assistantRequestOptions(model, maxTokens),
        system,
        messages: [{ role: "user", content: userMessage }],
      });
      reportAnthropicUsage(response);
      reply = replyText(response);
    } else if (provider.type === "openai") {
      const apiKey = provider.apiKey || process.env.OPENAI_API_KEY;
      if (!apiKey) throw new Error("No API key configured for this provider.");
      const client = new OpenAI({ apiKey, ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}) });
      const response = await client.chat.completions.create({
        model,
        max_tokens: maxTokens,
        messages: [{ role: "system", content: system }, { role: "user", content: userMessage }],
      });
      reportOpenAIUsage(response);
      reply = response.choices[0]?.message.content ?? "";
    } else if (provider.type === "codex-cli") {
      reply = await runCodexText(`${system}\n\n${userMessage}`, {
        configDir: provider.configDir ?? undefined, model, credentialsJson: provider.credentialsJson ?? undefined,
      });
    } else {
      reply = await runClaudeCli(`${system}\n\n${userMessage}`, model, provider.configDir ?? undefined, provider.credentialsJson ?? undefined);
    }
    usage = { ...(llmCallStorage.getStore()?.usage ?? {}) };
    return reply;
  });
  const cost = usageCost(usage.responseModel ?? model, {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheCreationTokens: usage.cacheCreationTokens ?? 0,
    cacheCreation1hTokens: usage.cacheCreation1hTokens ?? 0,
  }, parseCustomPricing(provider.customPricing ?? null));
  return { text, usage, model: usage.responseModel ?? model, cost };
}

/** `claude -p` with no tools, JSON output (for usage), on the light model. */
function runClaudeCli(prompt: string, model: string, configDir?: string, credentialsJson?: string): Promise<string> {
  if (configDir && credentialsJson) {
    try {
      if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
      writeFileSync(`${configDir}/.credentials.json`, credentialsJson, { encoding: "utf8", mode: 0o600 });
    } catch { /* non-fatal */ }
  }
  return new Promise((resolve, reject) => {
    const child = spawnAgent("claude", ["-p", prompt, "--output-format", "json", "--tools", "", "--model", model], {
      cwd: "/tmp",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: CLI_TIMEOUT_MS,
      env: {
        ...agentBaseEnv(),
        ...claudeEntrypointEnv(),
        ANTHROPIC_API_KEY: undefined,
        PATH: [process.env.PATH ?? "", process.env.CLAUDE_PATH].filter(Boolean).join(":"),
        ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("close", (code) => {
      const text = claudeCliText(out);
      if (code !== 0) reject(new Error((err || text).trim() || `Claude CLI exited with code ${code}`));
      else resolve(text.trim());
    });
    child.on("error", (e) => reject(e));
  });
}
