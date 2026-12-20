export interface ExecutionResult {
  success: boolean;
  shouldRetry: boolean;
  budgetExceeded?: boolean;
  retryAfter?: Date;
  error?: string;
  /**
   * The provider could not authenticate (expired/revoked login, bad API key). Nothing is wrong
   * with the task, so the worker hands it to another provider rather than failing it.
   */
  authFailed?: boolean;
  /** Uncached input tokens — cache reads/writes are separate, for every provider (see src/lib/token-cost.ts). */
  inputTokens?: number;
  outputTokens?: number;
  /** Prompt-cache reads, where the provider reports them. */
  cacheReadTokens?: number;
  /** Prompt-cache writes (5-minute and 1-hour), where the provider reports them. */
  cacheCreationTokens?: number;
  /** The part of `cacheCreationTokens` written with the 1-hour TTL (priced at 2x input, not 1.25x). */
  cacheCreation1hTokens?: number;
  /**
   * The run's cost at API prices, worked out request by request (so long-context tiers and
   * every model the run used are priced right). Undefined when the provider doesn't
   * compute it — the worker then prices the summed usage. Null when a model has no price.
   */
  costUsd?: number | null;
  /** The model that actually answered, when the provider reports it (telemetry only). */
  model?: string;
  /** Claude CLI: the session the run used, so an interrupted run can be resumed (cli-session.ts). */
  sessionId?: string;
  /**
   * The provider emitted one `chat <model>` span per model call carrying its usage (Claude CLI,
   * see tool-spans.ts), so the `invoke_agent` span must not carry the run's usage too.
   */
  callSpans?: boolean;
  /**
   * The model's own stop reasons over the run (`end_turn`, `tool_use`, `max_tokens`, `length`, …),
   * distinct, when the provider reports them — telemetry's `gen_ai.response.finish_reasons`.
   */
  finishReasons?: string[];
}

export interface PromptAttachment {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  size: number;
}

export interface PromptContent {
  system: string;
  user: string;
  attachments?: PromptAttachment[];
  /**
   * Sub-folder (relative to the workspace root) where the attachment files
   * should be copied when the agent runs. Empty / undefined means the
   * workspace root.
   */
  attachmentsFolder?: string;
}

export type MessageFetcher = () => Promise<{ id: string; content: string } | null>;
export type CancelChecker = () => Promise<boolean>;
/** Live usage of the run so far (this run only), with its API-price cost when the provider knows it. */
export type LiveUsage = import("../token-cost").TokenUsage & { costUsd?: number | null };
export type TokenUpdateCallback = (usage: LiveUsage) => void | Promise<void>;

export interface Provider {
  /**
   * Environment overlay applied to the agent this provider spawns (or to the shell
   * commands it runs, for the API-based providers). Carries per-task tool access:
   * credentials for granted tools, stripped credentials + PATH shims for denied
   * ones. See src/lib/agent-tools.ts.
   */
  agentEnv?: AgentEnvOverlay;
  /**
   * External MCP servers (Settings → MCP Servers) handed to the agent. Only the
   * CLI-based providers (`cli`, `codex-cli`) read it. See src/lib/mcp-servers.ts.
   */
  mcp?: AgentMcpConfig;
  /**
   * The connection's custom per-model prices (`AIProvider.customPricing`), which beat the
   * built-in table wherever the provider prices its usage. See src/lib/custom-pricing.ts.
   */
  customPricing?: CustomPricing | null;
  /**
   * Context compaction window in tokens (Settings → AI → "Context compaction", resolved by
   * resolveAutoCompactWindow()); null = "off" (only the model's own limit). Undefined = the
   * default. Read by the providers that run their own loop or flags (`api`, `claude-pki`,
   * `openai`, `codex-cli`); the Claude CLI gets it as an env var instead. See
   * src/lib/context-compaction.ts.
   */
  autoCompactWindow?: number | null;
  execute(
    taskId: string,
    prompt: PromptContent,
    onOutput: (chunk: string, level?: "info" | "error" | "system") => void,
    getNextMessage?: MessageFetcher,
    cwd?: string,
    isCancelled?: CancelChecker,
    onTokenUpdate?: TokenUpdateCallback,
  ): Promise<ExecutionResult>;
}

import type { AgentEnvOverlay } from "../agent-tools";
import type { AgentMcpConfig } from "../mcp-servers";
import type { CustomPricing } from "../custom-pricing";
import { CliProvider } from "./cli";
import { ApiProvider } from "./api";
import { OpenAIProvider } from "./openai";
import { ClaudePkiProvider } from "./claude-pki";
import { CodexCliProvider } from "./codex-cli";

export { CliProvider } from "./cli";
export { ApiProvider } from "./api";
export { OpenAIProvider } from "./openai";
export { ClaudePkiProvider } from "./claude-pki";
export { CodexCliProvider } from "./codex-cli";

export function createProvider(
  type: "cli" | "api" | "openai" | "claude-pki" | "codex-cli",
  options?: {
    apiKey?: string;
    model?: string;
    baseURL?: string;
    timeoutMs?: number;
    maxTokens?: number;
    configDir?: string;
    maxOutputTokens?: number;
    pkiCert?: Buffer;
    pkiPassphrase?: string;
    proxyUrl?: string;
    // Thinking-effort override — passed as `--effort` to the Claude CLI or
    // `output_config.effort` to the Anthropic API. See src/lib/effort.ts.
    effort?: string;
    /** Per-task tool access env overlay (see src/lib/agent-tools.ts). */
    agentEnv?: AgentEnvOverlay;
    /** External MCP servers for the agent (see src/lib/mcp-servers-runtime.ts). */
    mcp?: AgentMcpConfig;
    /** Custom per-model prices for this connection (see src/lib/custom-pricing.ts). */
    customPricing?: CustomPricing | null;
    /** Context compaction window (see Provider.autoCompactWindow). */
    autoCompactWindow?: number | null;
    /**
     * Claude CLI only: how long a run stays open for background work after the agent ended
     * its turn (see CliProvider.backgroundGraceMs and src/lib/providers/cli-background.ts).
     */
    backgroundGraceMs?: number;
  },
): Provider {
  const provider = createProviderInstance(type, options);
  if (options?.agentEnv) provider.agentEnv = options.agentEnv;
  if (options?.mcp) provider.mcp = options.mcp;
  if (options?.customPricing) provider.customPricing = options.customPricing;
  if (options && options.autoCompactWindow !== undefined) provider.autoCompactWindow = options.autoCompactWindow;
  if (options?.backgroundGraceMs !== undefined && provider instanceof CliProvider) provider.backgroundGraceMs = options.backgroundGraceMs;
  return provider;
}

function createProviderInstance(
  type: Parameters<typeof createProvider>[0],
  options?: Parameters<typeof createProvider>[1],
): Provider {
  if (type === "api") {
    return new ApiProvider(options?.apiKey, options?.model, options?.baseURL, options?.timeoutMs, options?.maxTokens, options?.effort);
  }
  if (type === "openai") {
    return new OpenAIProvider(options?.apiKey, options?.model, options?.baseURL, options?.timeoutMs, options?.maxTokens);
  }
  if (type === "claude-pki") {
    if (!options?.pkiCert) {
      throw new Error("claude-pki provider requires a .p12 client certificate");
    }
    return new ClaudePkiProvider(
      options.pkiCert,
      options.pkiPassphrase,
      options.apiKey,
      options.model,
      options.baseURL,
      options.proxyUrl,
      options.timeoutMs,
      options.maxTokens,
      options.effort,
    );
  }
  if (type === "codex-cli") {
    return new CodexCliProvider(options?.timeoutMs, options?.configDir, options?.model, options?.effort);
  }
  return new CliProvider(options?.timeoutMs, options?.maxTokens, options?.configDir, options?.model, options?.maxOutputTokens, options?.effort);
}
