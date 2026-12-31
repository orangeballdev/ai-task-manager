import { spawnAgent } from "../agent-sandbox-runtime";
import { agentBaseEnv } from "../agent-env";
import { budgetTokensOf } from "../token-budget";
import { detectProviderAuthFailure, tailLines } from "../auth-failure";
import { parseOutput } from "../output-parser";
import { recordCommandResult } from "../verification-state";
import { agentTelemetryEnv, currentOtelConfig } from "../otel-config";
import { ambientResourceAttributes } from "../otel-context";
import type { CancelChecker, ExecutionResult, Provider, TokenUpdateCallback } from "./index";
import { applyEnvOverlay, type AgentEnvOverlay } from "../agent-tools";
import type { AgentMcpConfig } from "../mcp-servers";
import { ToolSpanTracker } from "./tool-spans";
import type { CustomPricing } from "../custom-pricing";
import { CliUsageTracker, cliModelUsageByModel, fromCliApiUsage, type CliApiUsage, type CliModelUsage } from "./cli-usage";
import {
  describeModelFallback,
  describeUnrecognizedModelWarning,
  detectCliModelRejection,
  parseUnrecognizedModelWarning,
  type CliModelRejection,
} from "./cli-model-errors";
import { claudeEntrypointEnv } from "@/lib/claude-entrypoint";
import { cliUserMessageLine, formatLiveUserMessage, LIVE_MESSAGE_DELIVERED } from "../live-message";
import { isMissingSessionError, isValidSessionId } from "./cli-session";
import {
  BackgroundTaskTracker,
  DEFAULT_BACKGROUND_GRACE_MINUTES,
  backgroundFinishedMessage,
  describeBackgroundGraceExpired,
  describeWaitingForBackground,
  type CliTaskEvent,
} from "./cli-background";
import { describeKilledProcesses, killProcessTree, trackProcessTree } from "../process-tree";

/** How long a finished background task may sit unanswered before the agent is prompted
 * to carry on (the CLI normally starts that turn by itself, within a second or two). */
const BACKGROUND_NUDGE_MS = 20_000;

/** After the grace period killed the leftover background processes and closed stdin, how long
 * the CLI gets to exit on its own before its whole process tree is killed too. */
const BACKGROUND_EXIT_GRACE_MS = 30_000;

const TASK_COMPLETE_MARKER = "---TASK_COMPLETE---";

interface StreamEvent extends CliTaskEvent {
  type: string;
  subtype?: string;
  message?: {
    content?: Array<
      | { type: "text"; text: string }
      | { type: "thinking"; thinking: string }
      | { type: "tool_use"; id: string; name: string; input: unknown }
      | { type: "tool_result"; tool_use_id: string; content?: unknown; is_error?: boolean }
    >;
    id?: string;
    usage?: CliApiUsage;
    model?: string;
    stop_reason?: string | null;
  };
  /** Set on events of a subagent's conversation: the Agent tool call that started it. */
  parent_tool_use_id?: string | null;
  result?: string;
  is_error?: boolean;
  /** On the `result` event: the main conversation's cumulative usage. */
  usage?: CliApiUsage;
  /** On the `result` event: every model call of the run, per model (see cli-usage.ts). */
  modelUsage?: Record<string, CliModelUsage>;
  /** On the final `result` event: why the last model turn stopped (`end_turn`, `max_tokens`, …). */
  stop_reason?: string | null;
  /** The CLI session this event belongs to (on `system` init and every later event). */
  session_id?: string;
}

/**
 * Pairs Bash `tool_use` blocks with the `tool_result` that reports their
 * outcome, so build/lint/test runs can be written to the workspace's
 * verification ledger (see src/lib/verification-state.ts). Nothing here is
 * logged — it only feeds the resume prompt.
 */
interface BashTracker {
  pending: Map<string, string>;
  workspacePath?: string;
}

// Markers that mean a command failed even if the event didn't set `is_error`.
// Only used to *downgrade* a result: a false "failed" costs one re-run, while a
// false "passed" would let a resumed agent skip a check that never succeeded.
const FAILURE_MARKERS = /(?:^|\n)\s*Error:|Command failed|exit code (?!0\b)\d+/i;

function toolResultLooksFailed(block: { content?: unknown; is_error?: boolean }): boolean {
  if (block.is_error) return true;
  const content = block.content;
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
  return FAILURE_MARKERS.test(text);
}

interface ProcessResult {
  completed: boolean;
}

function processStreamEvent(
  event: StreamEvent,
  onOutput: (chunk: string, level?: "info" | "error" | "system") => void,
  bashTracker?: BashTracker,
): ProcessResult {
  let completed = false;

  // Token usage is tracked separately, by CliUsageTracker (see handleEvent).
  if (event.type === "assistant" && event.message?.content) {
    for (const block of event.message.content) {
      if (block.type === "text") {
        if (block.text.includes(TASK_COMPLETE_MARKER)) {
          completed = true;
          const clean = block.text.replace(TASK_COMPLETE_MARKER, "").trimEnd();
          if (clean) onOutput(clean, "info");
        } else if (block.text) {
          onOutput(block.text, "info");
        }
      } else if (block.type === "thinking") {
        // Usually redacted (empty), but the model sometimes says something meant for the
        // user here — e.g. its answer to a "Guide the agent" message, or the progress
        // note the CLI nudges it for after a long silence. Dropping it hid those replies.
        const thought = block.thinking?.trim();
        if (thought) onOutput(thought, "info");
      } else if (block.type === "tool_use") {
        onOutput(`[${block.name}] ${JSON.stringify(block.input)}`, "system");
        if (bashTracker && /^bash$/i.test(block.name)) {
          const command = (block.input as { command?: unknown } | null)?.command;
          if (typeof command === "string" && command.trim()) {
            bashTracker.pending.set(block.id, command);
          }
        }
      }
    }
  } else if (event.type === "user" && event.message?.content) {
    for (const block of event.message.content) {
      if (block.type === "tool_use") {
        onOutput(`[tool_result] ${JSON.stringify((block as { type: string; text?: string }).text ?? block)}`, "system");
      } else if (block.type === "tool_result" && bashTracker) {
        const command = bashTracker.pending.get(block.tool_use_id);
        if (command !== undefined) {
          bashTracker.pending.delete(block.tool_use_id);
          recordCommandResult(bashTracker.workspacePath, command, !toolResultLooksFailed(block));
        }
      }
    }
  } else if (event.type === "result") {
    // Do NOT re-output the result text — it was already streamed via assistant events.
    if (event.subtype === "success") {
      // Only check for the completion marker; the text itself was already streamed
      if ((event.result ?? "").includes(TASK_COMPLETE_MARKER)) {
        completed = true;
      }
    } else if (event.is_error && event.result) {
      onOutput(event.result, "error");
    }
  }

  return { completed };
}

export class CliProvider implements Provider {
  agentEnv?: AgentEnvOverlay;
  mcp?: AgentMcpConfig;
  customPricing?: CustomPricing | null;
  /**
   * Re-open an interrupted run's own session (`--resume`) and send `message` instead of the
   * prompt's user text — see src/lib/providers/cli-session.ts. If the CLI can't find the
   * session, the run starts fresh with the full prompt.
   */
  resume?: { sessionId: string; message: string };
  /**
   * How long the session is kept open for background work after the agent ended its turn
   * (see cli-background.ts). Once it's up, the leftover background processes are killed and
   * the run finishes on the agent's final result. Set by createProvider() from the worker's
   * `background_task_grace_minutes` setting.
   */
  backgroundGraceMs: number = DEFAULT_BACKGROUND_GRACE_MINUTES * 60_000;
  private timeoutMs: number;
  private maxTokens?: number;
  private configDir?: string;
  private model?: string;
  private maxOutputTokens?: number;
  // Thinking-effort override — forwarded to the CLI as `--effort <level>`.
  // One of "low" | "medium" | "high" | "xhigh" | "max" (see src/lib/effort.ts).
  private effort?: string;

  constructor(timeoutMs?: number, maxTokens?: number, configDir?: string, model?: string, maxOutputTokens?: number, effort?: string) {
    this.timeoutMs = timeoutMs ?? 3600000;
    this.maxTokens = maxTokens;
    this.configDir = configDir;
    this.model = model;
    this.maxOutputTokens = maxOutputTokens;
    this.effort = effort;
  }

  // Set by runOnce() when the CLI refused to run `--model` (see cli-model-errors.ts). Its
  // `[claude-code:unrecognized_model]` stderr warning is *not* a refusal: the run continues.
  private modelRejection: CliModelRejection | null = null;
  // Set by runOnce() when `--resume` named a session the CLI doesn't have.
  private resumeMissing = false;

  async execute(
    taskId: string,
    prompt: import("./index").PromptContent,
    onOutput: (chunk: string, level?: "info" | "error" | "system") => void,
    getNextMessage?: import("./index").MessageFetcher,
    cwd?: string,
    isCancelled?: CancelChecker,
    onTokenUpdate?: TokenUpdateCallback,
  ): Promise<ExecutionResult> {
    this.modelRejection = null;
    let result = await this.runOnce(taskId, prompt, onOutput, getNextMessage, cwd, isCancelled, onTokenUpdate);
    if (this.resumeMissing) {
      onOutput("The previous Claude session couldn't be found. Starting a fresh session with the full prompt.", "system");
      this.resume = undefined;
      this.resumeMissing = false;
      result = await this.runOnce(taskId, prompt, onOutput, getNextMessage, cwd, isCancelled, onTokenUpdate);
    }
    // A model the CLI refuses outright (doesn't exist, or needs a newer CLI) must not fail the
    // task: retry once without `--model`, so the CLI uses its own default model.
    if (!result.success && this.model && this.modelRejection) {
      onOutput(describeModelFallback(this.model, this.modelRejection), "system");
      this.model = undefined;
      return this.runOnce(taskId, prompt, onOutput, getNextMessage, cwd, isCancelled, onTokenUpdate);
    }
    return result;
  }

  private async runOnce(
    taskId: string,
    prompt: import("./index").PromptContent,
    onOutput: (chunk: string, level?: "info" | "error" | "system") => void,
    getNextMessage?: import("./index").MessageFetcher,
    cwd?: string,
    isCancelled?: CancelChecker,
    onTokenUpdate?: TokenUpdateCallback,
  ): Promise<ExecutionResult> {
    // Tools run inside the CLI; their spans are rebuilt from its event stream (telemetry only).
    // Tools and model calls run inside the CLI; their spans are rebuilt from its event stream.
    const toolSpans = new ToolSpanTracker({ conversationId: taskId, providerName: "anthropic" });
    return new Promise<ExecutionResult>((resolve) => {
      const infoOutput: string[] = [];
      const stderrOutput: string[] = [];
      const errorOutput: string[] = [];
      let completed = false;
      let resolved = false;
      let budgetExceeded = false;
      let lineBuffer = "";
      let killProcess: (() => void) | null = null;
      // Token usage and cost: deduplicated per response while streaming, then the result
      // event's per-model totals (which include background and subagent calls).
      const usageTracker = new CliUsageTracker(this.model, this.customPricing);
      let responseModel: string | undefined;
      let finalStopReason: string | undefined;
      let sessionId: string | undefined;
      let sawAssistant = false;
      const resume = this.resume;

      const trackingOnOutput = (chunk: string, level?: "info" | "error" | "system") => {
        if (level === "info") infoOutput.push(chunk);
        if (level === "error") errorOutput.push(chunk);
        onOutput(chunk, level);
      };

      const bashTracker: BashTracker = { pending: new Map(), workspacePath: cwd };
      // Background work the agent started (see cli-background.ts): a turn that ends while
      // some is still running must not close stdin, or the CLI exits and kills it.
      const background = new BackgroundTaskTracker();
      let turnActive = true;
      let waitingForBackground = false;
      let backgroundNudge: ReturnType<typeof setTimeout> | null = null;
      const clearBackgroundNudge = () => {
        if (backgroundNudge) { clearTimeout(backgroundNudge); backgroundNudge = null; }
      };
      // Bounded wait for background work after the agent's turn ended (see onTurnResult).
      let backgroundGrace: ReturnType<typeof setTimeout> | null = null;
      let backgroundExitTimer: ReturnType<typeof setTimeout> | null = null;
      // Set once the grace period ran out and the leftover background work was killed: the
      // run then ends on the agent's final result rather than on how the CLI exited.
      let graceExpired = false;
      let lastTurnErrored = false;
      const clearBackgroundGrace = () => {
        if (backgroundGrace) { clearTimeout(backgroundGrace); backgroundGrace = null; }
      };
      const graceMs = this.backgroundGraceMs;

      const handleEvent = (event: StreamEvent) => {
        if (isValidSessionId(event.session_id)) sessionId = event.session_id;
        if (event.type === "assistant") {
          sawAssistant = true;
          turnActive = true;
          clearBackgroundNudge();
          // The agent is working again; a later wait for background work gets a fresh period.
          clearBackgroundGrace();
        }
        if (background.handle(event) && waitingForBackground && !turnActive && !background.hasPending) {
          onBackgroundDone();
        }
        // One `chat <model>` span per model call, carrying that call's usage (tool-spans.ts).
        if (event.type === "assistant" && event.message?.usage) {
          toolSpans.modelTurn(event.message.id, event.message.model, fromCliApiUsage(event.message.usage), { thread: event.parent_tool_use_id, stopReason: event.message.stop_reason });
        } else if (event.type === "user") {
          toolSpans.turnInput(event.parent_tool_use_id);
        } else if (event.type === "result" && event.modelUsage) {
          toolSpans.backgroundUsage(cliModelUsageByModel(event.modelUsage));
        }
        for (const block of event.message?.content ?? []) {
          if (event.type === "assistant" && block.type === "tool_use") toolSpans.start(block.id, block.name, block.input);
          else if (event.type === "user" && block.type === "tool_result") toolSpans.end(block.tool_use_id, block.is_error, block.content);
        }
        const r = processStreamEvent(event, trackingOnOutput, bashTracker);
        if (r.completed) completed = true;
        // Each turn ends with a result event; stdin stays open until the last one.
        if (event.type === "result") onTurnResult(Boolean(event.is_error) || (event.subtype !== undefined && event.subtype !== "success"));
        // The CLI reports a refused model as an error result (subtype "success", is_error true).
        if (event.type === "result" && event.is_error && event.result && this.model) {
          this.modelRejection ??= detectCliModelRejection(event.result);
        }
        if (event.type === "result" && (event.usage || event.modelUsage)) {
          if (event.stop_reason) finalStopReason = event.stop_reason;
          usageTracker.result(event.usage, event.modelUsage, responseModel);
          if (onTokenUpdate) void onTokenUpdate(liveUsage());
        } else if (event.type === "assistant") {
          if (event.message?.model) responseModel = event.message.model;
          // The CLI sends one event per content block, each repeating the response's usage.
          if (!usageTracker.assistant(event.message?.id, event.message?.model, event.message?.usage)) return;
          if (onTokenUpdate) void onTokenUpdate(liveUsage());
          const { usage } = usageTracker.current();
          // Check token budget (cache reads excluded) after each new response
          if (this.maxTokens && !budgetExceeded && budgetTokensOf(usage) >= this.maxTokens) {
            budgetExceeded = true;
            onOutput(`Token budget of ${this.maxTokens.toLocaleString()} tokens reached. Stopping execution gracefully.`, "system");
            if (killProcess) killProcess();
          }
        }
      };

      const liveUsage = () => {
        const { usage, costUsd } = usageTracker.current();
        return { ...usage, costUsd };
      };
      const getTokens = () => {
        if (!usageTracker.hasUsage) {
          return { model: responseModel, finishReasons: finalStopReason ? [finalStopReason] : undefined, sessionId };
        }
        const { usage, costUsd } = usageTracker.current();
        return {
          ...usage,
          costUsd,
          model: responseModel,
          finishReasons: finalStopReason ? [finalStopReason] : undefined,
          sessionId,
          // The usage is on per-call `chat` spans; the agent span mustn't carry it as well.
          callSpans: toolSpans.callCount > 0,
        };
      };

      onOutput(`Spawning Claude CLI${cwd ? ` in: ${cwd}` : ""}`, "system");

      // Image attachments are copied into the workspace by the worker before any
      // provider runs (copyAttachmentsToWorkspace() in runTask), so every provider
      // type — and every team stage — sees them, and a missing file is logged.

      // The prompt goes in over stdin as stream-json, and stdin stays open for the whole
      // run: that's how messages the user sends while the task runs ("Guide the agent")
      // reach the live session. The CLI folds a message written mid-turn into that turn,
      // or runs it as a new turn after it; it exits once stdin is closed and every queued
      // turn is done. See the message delivery below.
      const cliArgs = ["--system-prompt", prompt.system, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"];
      if (this.model) cliArgs.push("--model", this.model);
      if (this.effort) cliArgs.push("--effort", this.effort);
      // Settings → MCP Servers, through the worker's relay — and nothing else: a repo's .mcp.json or
      // the signed-in account's own connectors would bypass the approval rules.
      cliArgs.push("--strict-mcp-config");
      if (this.mcp?.claudeConfigPath) cliArgs.push("--mcp-config", this.mcp.claudeConfigPath);
      if (resume) {
        cliArgs.push("--resume", resume.sessionId);
        onOutput(`Resuming the agent's previous Claude session (${resume.sessionId}) instead of starting over.`, "system");
      }

      const child = spawnAgent("claude", cliArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd,
        env: applyEnvOverlay({
          ...agentBaseEnv(),
          ...claudeEntrypointEnv(),
          PATH: [process.env.PATH ?? "", process.env.CLAUDE_PATH].filter(Boolean).join(":"),
          ...(this.configDir ? { CLAUDE_CONFIG_DIR: this.configDir } : {}),
          ...(this.maxOutputTokens ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(this.maxOutputTokens) } : {}),
          // Opt-in (Settings → Observability): Claude Code exports its own telemetry to our collector.
          ...(() => { const otel = currentOtelConfig(); return otel ? agentTelemetryEnv(otel, { ...ambientResourceAttributes(), "ctm.task.id": taskId }) : {}; })(),
        }, this.agentEnv),
      });

      // ── Live input: the prompt, then any message the user sends while the task runs ──
      let inputOpen = true;
      // Serializes the message poller and the end-of-turn check, so a message is never
      // written after stdin was closed, and two checks can't race for the same message.
      let inputQueue: Promise<void> = Promise.resolve();
      const writeInput = (text: string): boolean => {
        if (!inputOpen || !child.stdin || child.stdin.destroyed) return false;
        try {
          child.stdin.write(cliUserMessageLine(text));
          return true;
        } catch {
          return false;
        }
      };
      const closeInput = () => {
        if (!inputOpen) return;
        inputOpen = false;
        if (messagePoller) { clearInterval(messagePoller); messagePoller = null; }
        clearBackgroundNudge();
        clearBackgroundGrace();
        try { child.stdin?.end(); } catch { /* already gone */ }
      };
      // Kills the CLI *and everything it started* (background shells, headless browsers, dev
      // servers…), not just the CLI's own pid — see src/lib/process-tree.ts.
      const killTree = () => {
        closeInput();
        const killed = killProcessTree(child.pid, { includeRoot: true });
        if (killed.length === 0) {
          try { child.kill("SIGTERM"); } catch { /* already gone */ }
        }
      };
      /** Delivers the oldest unsent message, if any. Returns whether one was delivered. */
      const deliverNextMessage = async (): Promise<boolean> => {
        if (!getNextMessage || !inputOpen) return false;
        const msg = await getNextMessage();
        if (!msg) return false;
        if (!writeInput(formatLiveUserMessage(msg.content))) return false;
        onOutput(LIVE_MESSAGE_DELIVERED, "system");
        return true;
      };
      const enqueueInput = (fn: () => Promise<void>) => {
        inputQueue = inputQueue.then(fn).catch(() => { /* a DB hiccup must never fail the run */ });
      };
      // A turn just ended. Hand the agent anything the user sent meanwhile; with nothing
      // left to say, close stdin so the CLI exits. An error result (rate limit, refused
      // model, …) ends the run outright.
      const onTurnResult = (isError: boolean) => {
        turnActive = false;
        lastTurnErrored = isError;
        enqueueInput(async () => {
          if (!inputOpen) return;
          if (!isError && await deliverNextMessage()) return;
          // Background work still running: keep the session open so the CLI can hand the
          // agent its completion as a new turn (the message poller keeps running meanwhile) —
          // but only for the grace period, so a background job that never exits can't hold
          // the task open until the task timeout.
          if (!isError && background.hasPending) {
            // What ended during the turn the agent has already seen.
            background.takeFinished();
            if (!waitingForBackground) onOutput(describeWaitingForBackground(background.pending, graceMs), "system");
            waitingForBackground = true;
            if (!backgroundGrace && graceMs > 0) backgroundGrace = setTimeout(onBackgroundGraceExpired, graceMs);
            return;
          }
          waitingForBackground = false;
          closeInput();
        });
      };
      // The agent ended its turn a grace period ago and its background work is still running:
      // stop waiting. stdin is closed first (so the CLI doesn't hand the agent the kill as a new
      // turn), then every process the CLI started is killed — whole trees and process groups,
      // so grandchildren like Chromium renderers go too. The CLI then exits on its own; if it
      // doesn't, it's killed as well. The run's outcome is the agent's final result.
      const onBackgroundGraceExpired = () => {
        backgroundGrace = null;
        enqueueInput(async () => {
          if (!inputOpen || turnActive || !background.hasPending) return;
          graceExpired = true;
          onOutput(describeBackgroundGraceExpired(background.pending, graceMs), "system");
          closeInput();
          const killed = killProcessTree(child.pid, { includeRoot: false });
          onOutput(
            killed.length > 0
              ? `Killed ${killed.length} leftover background process${killed.length === 1 ? "" : "es"}: ${describeKilledProcesses(killed)}`
              : "No leftover background processes were found to kill.",
            "system",
          );
          backgroundExitTimer = setTimeout(() => {
            backgroundExitTimer = null;
            if (resolved) return;
            onOutput("The Claude CLI didn't exit after its background work was stopped. Killing it.", "system");
            killTree();
          }, BACKGROUND_EXIT_GRACE_MS);
          backgroundExitTimer.unref?.();
        });
      };
      // Everything the agent was waiting on has ended. The CLI normally starts a turn for
      // the notification by itself; if it hasn't after a while, prompt the agent to carry on.
      const onBackgroundDone = () => {
        clearBackgroundNudge();
        backgroundNudge = setTimeout(() => {
          backgroundNudge = null;
          enqueueInput(async () => {
            if (!inputOpen || turnActive || background.hasPending) return;
            const finished = background.takeFinished();
            if (writeInput(backgroundFinishedMessage(finished))) {
              onOutput("Background work finished. Prompting the agent to carry on.", "system");
            } else {
              closeInput();
            }
          });
        }, BACKGROUND_NUDGE_MS);
      };

      child.stdin?.on("error", () => { /* EPIPE once the CLI has exited — nothing to do */ });
      writeInput(resume ? resume.message : prompt.user);

      let messagePoller: ReturnType<typeof setInterval> | null = getNextMessage
        ? setInterval(() => {
            enqueueInput(async () => {
              while (await deliverNextMessage()) { /* drain everything queued */ }
            });
          }, 2000)
        : null;

      killProcess = killTree;
      // A worker that exits mid-run takes the agent's process tree with it.
      trackProcessTree(child);
      onOutput(`Claude CLI started (PID: ${child.pid})`, "system");

      const timer = this.timeoutMs > 0
        ? setTimeout(() => {
            if (resolved) return;
            resolved = true;
            killTree();
            const minutes = Math.round(this.timeoutMs / 60000);
            onOutput(`Task timed out after ${minutes} minute${minutes !== 1 ? "s" : ""}`, "error");
            resolve({ success: false, shouldRetry: false, error: "Task timed out", ...getTokens() });
          }, this.timeoutMs)
        : undefined;

      let cancelPoller: ReturnType<typeof setInterval> | null = null;
      if (isCancelled) {
        cancelPoller = setInterval(async () => {
          try {
            if (await isCancelled()) {
              clearInterval(cancelPoller!);
              cancelPoller = null;
              killTree();
              if (!resolved) {
                resolved = true;
                if (timer) clearTimeout(timer);
                onOutput("Task cancelled by user", "system");
                resolve({ success: false, shouldRetry: false, error: "Task killed", ...getTokens() });
              }
            }
          } catch { /* ignore */ }
        }, 2000);
      }

      const finish = (exitCode: number | null) => {
        if (cancelPoller) { clearInterval(cancelPoller); cancelPoller = null; }
        if (backgroundExitTimer) { clearTimeout(backgroundExitTimer); backgroundExitTimer = null; }
        closeInput();
        if (timer) clearTimeout(timer);
        if (resolved) return;
        resolved = true;

        // Flush any remaining buffered line
        if (lineBuffer.trim()) {
          try {
            const event = JSON.parse(lineBuffer) as StreamEvent;
            handleEvent(event);
          } catch {
            trackingOnOutput(lineBuffer, "info");
          }
          lineBuffer = "";
        }

        onOutput(`Claude CLI exited with code: ${exitCode ?? "null"}`, "system");
        // The grace period stopped leftover background work after the agent had already ended
        // its turn: a non-zero exit (or a kill) is ours, not the agent's — go by its last result.
        const code = graceExpired && !lastTurnErrored && exitCode !== 0 ? 0 : exitCode;

        // `--resume` of a session the CLI doesn't have: execute() reruns with the full prompt.
        if (resume && !sawAssistant && !completed && isMissingSessionError(stderrOutput.join("") + "\n" + errorOutput.join("\n"))) {
          this.resumeMissing = true;
          resolve({ success: false, shouldRetry: false, error: "Previous session not found", ...getTokens() });
          return;
        }

        if (budgetExceeded) {
          resolve({ success: true, shouldRetry: false, budgetExceeded: true, ...getTokens() });
          return;
        }

        // If the task already completed successfully, never treat it as rate-limited.
        // Scan stderr + error events with full pattern set; scan assistant info text
        // with high-confidence patterns only (the Pro CLI emits "You've hit your limit
        // · resets …" through stdout assistant text, but generic mentions of rate
        // limits in Claude's own discussion should not trigger a retry).
        if (!completed) {
          const errText = stderrOutput.join("") + "\n" + errorOutput.join("\n");
          if (this.model && code !== 0) this.modelRejection ??= detectCliModelRejection(errText);
          if (this.modelRejection) {
            resolve({ success: false, shouldRetry: false, error: `Model ${this.model} refused by the Claude CLI`, ...getTokens() });
            return;
          }
          const errParsed = parseOutput(errText, { includeAmbiguous: true });
          if (errParsed.shouldRetry) {
            resolve({ success: false, shouldRetry: true, retryAfter: errParsed.retryAfter, ...getTokens() });
            return;
          }
          const infoParsed = parseOutput(infoOutput.join("\n"));
          if (infoParsed.shouldRetry) {
            resolve({ success: false, shouldRetry: true, retryAfter: infoParsed.retryAfter, ...getTokens() });
            return;
          }
        }

        if (code === 0 || completed) {
          resolve({ success: true, shouldRetry: false, ...getTokens() });
        } else {
          // A dead login ("Failed to authenticate: OAuth session expired and could not be
          // refreshed") isn't the task's fault. Only diagnostic output is scanned — stderr,
          // error events and the last few lines the CLI printed before exiting — so an agent
          // merely *discussing* auth can't trip it.
          const authLine = detectProviderAuthFailure(
            [stderrOutput.join(""), errorOutput.join("\n"), tailLines(infoOutput)].join("\n"),
          );
          if (authLine) {
            resolve({ success: false, shouldRetry: false, authFailed: true, error: authLine, ...getTokens() });
            return;
          }
          resolve({ success: false, shouldRetry: false, error: `CLI exited with code ${code}`, ...getTokens() });
        }
      };

      child.stdout.on("data", (data: Buffer) => {
        lineBuffer += data.toString();

        const lines = lineBuffer.split("\n");
        lineBuffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const event = JSON.parse(trimmed) as StreamEvent;
            handleEvent(event);
          } catch {
            // Not valid JSON — forward as raw text
            trackingOnOutput(trimmed, "info");
          }
        }
      });

      child.stderr.on("data", (data: Buffer) => {
        const chunk = data.toString();
        stderrOutput.push(chunk);
        // A model newer than the installed CLI only gets a warning; the run carries on with it.
        const lines = chunk.trimEnd().split("\n");
        const rest = lines.filter((line) => {
          const model = parseUnrecognizedModelWarning(line);
          if (model === null) return true;
          onOutput(describeUnrecognizedModelWarning(model), "system");
          return false;
        });
        if (rest.join("").trim()) onOutput(rest.join("\n"), "error");
      });

      child.on("close", finish);
      child.on("error", (err) => {
        if (cancelPoller) { clearInterval(cancelPoller); cancelPoller = null; }
        closeInput();
        clearTimeout(timer);
        if (resolved) return;
        resolved = true;
        const msg = (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "Claude CLI not found. Install it from https://claude.ai/download and make sure it is on your PATH."
          : `Failed to start Claude CLI: ${err.message}`;
        onOutput(msg, "error");
        resolve({ success: false, shouldRetry: false, error: msg });
      });
    }).finally(() => toolSpans.endAll());
  }
}
