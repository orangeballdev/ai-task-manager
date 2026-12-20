// Shared plumbing for the /api/assistant routes: who's calling, which model answers, and
// the server-sent-events response the turns stream through.
import type { NextRequest } from "next/server";
import { prisma } from "./db";
import { findSession } from "./auth/session";
import { SESSION_COOKIE } from "./auth/policy";
import { getEnabledPlugins } from "./workload-settings";
import { requestOrigin } from "./request-origin";
import { getProvider, providerUnavailableMessage } from "./smart-provider";
import { DEFAULT_ASSISTANT_MODEL } from "./models";
import { traceChatTurn } from "./chat-usage-runtime";
import type { ChatTurnKind, ChatTurnTelemetry } from "./chat-telemetry";
import { anthropicAssistantModel, type AssistantEvent, type AssistantModel } from "./assistant-runtime";
import { runAnthropicRequest, type GatewayProvider } from "./llm-gateway/backends";
import { resolveGatewayModel } from "./llm-gateway/routing";
import { modelFitsProvider } from "./slack-provider";
import { reportAnthropicPrompt, reportAnthropicUsage } from "./llm-usage-context";
import type { AssistantToolContext } from "./assistant-tools";
import { normalizeEffort, type TaskEffort } from "./effort";
import { fitEffortToProvider } from "./stage-run-settings";

/** Effort when neither the request nor the conversation sets one. */
export const DEFAULT_ASSISTANT_EFFORT: TaskEffort = "medium";

/**
 * The signed-in account, or null while sign-in is off (see src/lib/auth/CLAUDE.md). Read
 * from the request's session cookie (the proxy has already refused signed-out requests
 * when sign-in is required).
 */
export async function callerUserId(req: NextRequest): Promise<string | null> {
  return (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
}

export async function assistantToolContext(req: NextRequest, userId: string | null): Promise<AssistantToolContext> {
  return { userId, origin: requestOrigin(req), enabledPlugins: await getEnabledPlugins(prisma) };
}

export interface ResolvedAssistantModel {
  model: AssistantModel;
  provider: { id: string; type: string; name: string; model: string | null; customPricing?: string | null };
}

/** Model ids that mean "whatever the connection is configured with". */
const DEFAULT_MODEL_ALIASES = new Set(["", "default", "auto", "smart"]);

/**
 * The model that answers, on the provider a task would run on: an explicit `providerId`
 * (the conversation's, so a chat stays on one connection while it's usable), else the
 * smart pick when the Smart Provider Picker is on, else the default connection, else any
 * enabled one. Disabled connections are never used.
 *
 * Anthropic API connections are called directly (streamed, with thinking). Every other type
 * (Claude/Codex subscription CLIs, OpenAI-compatible) goes through the LLM gateway's backend,
 * which translates the Messages API request and emulates tool calling for the CLIs.
 *
 * The model is the request's, else the connection's, else the connection type's default
 * (DEFAULT_ASSISTANT_MODEL for the Claude API). A model of another vendor (a conversation
 * that moved from Claude to Codex) is dropped rather than sent to the wrong API.
 *
 * Effort is the request's (else DEFAULT_ASSISTANT_EFFORT), fitted to the provider and model
 * with fitEffortToProvider(): Codex tops out at `high`, OpenAI connections and older Claude
 * models take none.
 */
export async function resolveAssistantModel(
  providerId?: string | null,
  modelOverride?: string | null,
  effortOverride?: string | null,
): Promise<{ ok: true; value: ResolvedAssistantModel } | { ok: false; message: string }> {
  const { provider, throttledFallback } = await getProvider({ explicitProviderId: providerId || undefined });
  if (!provider) {
    return {
      ok: false,
      message: throttledFallback
        ? providerUnavailableMessage(throttledFallback)
        : "The assistant needs an AI provider (Settings → AI). None is enabled.",
    };
  }
  const wanted = [modelOverride, provider.model]
    .map((m) => m?.trim() ?? "")
    .find((m) => !DEFAULT_MODEL_ALIASES.has(m.toLowerCase()) && modelFitsProvider(m, provider.type));
  const info = { id: provider.id, type: provider.type, name: provider.name, model: provider.model ?? null, customPricing: provider.customPricing ?? null };
  const requestedEffort = normalizeEffort(effortOverride) ?? DEFAULT_ASSISTANT_EFFORT;

  if (provider.type === "api") {
    const apiKey = provider.apiKey || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return { ok: false, message: `No API key configured for provider "${provider.name}".` };
    const model = wanted || DEFAULT_ASSISTANT_MODEL;
    const { effort } = fitEffortToProvider(provider.type, model, requestedEffort);
    return {
      ok: true,
      value: { model: anthropicAssistantModel({ apiKey, baseURL: provider.baseUrl || undefined, model, effort }), provider: info },
    };
  }
  const { effort } = fitEffortToProvider(provider.type, wanted, requestedEffort);
  return { ok: true, value: { model: gatewayAssistantModel(provider as GatewayProvider, wanted, effort), provider: info } };
}

/**
 * The assistant's model on any non-API connection, through the LLM gateway backend. The reply
 * arrives whole (tool calls have to be parsed out of a CLI's text before anything is shown),
 * so its text is emitted in one piece. No MCP servers: the assistant uses only its own tools.
 */
function gatewayAssistantModel(provider: GatewayProvider, model: string | undefined, effort: TaskEffort | undefined): AssistantModel {
  const resolvedModel = resolveGatewayModel(model, provider);
  return {
    // Saved on the conversation; "default" keeps it on the connection's own model next turn.
    model: resolvedModel ?? "default",
    effort: effort ?? null,
    async respond(params, onText, signal) {
      reportAnthropicPrompt({ system: params.system, messages: params.messages });
      const result = await runAnthropicRequest(
        provider,
        {
          model: resolvedModel ?? "default",
          max_tokens: 32000,
          // Claude CLI → --effort, Codex → model_reasoning_effort, claude-pki → output_config.
          ...(effort ? { output_config: { effort } } : {}),
          system: params.system,
          tools: params.tools,
          tool_choice: { type: "auto" },
          messages: params.messages,
        },
        { signal, mcpServers: false },
      );
      if (!("message" in result)) throw new Error("Unexpected streamed reply from the provider.");
      // Thinking from a CLI has no API signature; kept, it would break the history if the
      // conversation later moves to an API connection (the CLIs ignore it on replay anyway).
      const message = { ...result.message, content: result.message.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking") };
      reportAnthropicUsage(message);
      for (const block of message.content) if (block.type === "text" && block.text) onText(block.text);
      return message;
    },
  };
}

/**
 * Runs one chat turn under usage tracking (src/lib/chat-usage-runtime.ts): an `invoke_agent
 * assistant` span with a `chat <model>` child per model call and an `execute_tool` child per
 * tool call, `ctm.chat.*` metrics, and `LlmGatewayUsage` rows with source "chat" for
 * Analytics. `resolved` is null when a decision runs without a model.
 */
export function traceAssistant<T>(
  turn: { resolved: ResolvedAssistantModel | null; conversationId: string; userId: string | null; kind: ChatTurnKind },
  fn: (telemetry: ChatTurnTelemetry) => Promise<T>,
): Promise<T> {
  return traceChatTurn(
    {
      turnKind: turn.kind,
      conversationId: turn.conversationId,
      userId: turn.userId,
      provider: turn.resolved?.provider ?? null,
      model: turn.resolved?.model.model ?? null,
    },
    fn,
  );
}

/**
 * A `text/event-stream` response: each event is one `data: <json>` line. Errors thrown by
 * `run` become an `error` event; the stream always closes.
 */
export function sseResponse(run: (emit: (e: AssistantEvent) => void) => Promise<void>, errorStatus?: (err: unknown) => string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let open = true;
      const emit = (e: AssistantEvent) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
        } catch {
          open = false; // client went away; the turn still finishes and is saved
        }
      };
      try {
        await run(emit);
      } catch (err) {
        emit({ type: "error", message: errorStatus?.(err) ?? (err instanceof Error ? err.message : "The assistant failed.") });
      } finally {
        open = false;
        try { controller.close(); } catch { /* already closed */ }
      }
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}
