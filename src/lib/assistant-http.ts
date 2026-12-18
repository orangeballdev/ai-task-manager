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
import { traceLlmCall } from "./gen-ai-otel";
import { anthropicAssistantModel, type AssistantEvent, type AssistantModel } from "./assistant-runtime";
import type { AssistantToolContext } from "./assistant-tools";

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
  provider: { id: string; type: string; name: string; model: string | null };
}

/**
 * The model that answers: an Anthropic API connection (explicit `providerId`, else the
 * usual default/smart resolution limited to API connections — tool calling needs the
 * Messages API), with the request's model, else the connection's, else the latest
 * default (DEFAULT_ASSISTANT_MODEL). Disabled connections are never used.
 */
export async function resolveAssistantModel(
  providerId?: string | null,
  modelOverride?: string | null,
): Promise<{ ok: true; value: ResolvedAssistantModel } | { ok: false; message: string }> {
  const { provider, throttledFallback } = await getProvider({ explicitProviderId: providerId || undefined, type: "api" });
  if (!provider) {
    return {
      ok: false,
      message: throttledFallback
        ? providerUnavailableMessage(throttledFallback)
        : "The assistant needs an Anthropic API connection (Settings → AI). None is enabled.",
    };
  }
  const apiKey = provider.apiKey || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { ok: false, message: `No API key configured for provider "${provider.name}".` };
  const configured = modelOverride?.trim() || provider.model?.trim();
  const model = configured && configured !== "smart" ? configured : DEFAULT_ASSISTANT_MODEL;
  return {
    ok: true,
    value: {
      model: anthropicAssistantModel({ apiKey, baseURL: provider.baseUrl || undefined, model }),
      provider: { id: provider.id, type: provider.type, name: provider.name, model: provider.model ?? null },
    },
  };
}

/** Wraps a turn in the assistant's `chat <model>` span (usage summed over its model calls). */
export function traceAssistant<T>(resolved: ResolvedAssistantModel | null, fn: () => Promise<T>): Promise<T> {
  if (!resolved) return fn();
  return traceLlmCall({ feature: "assistant", provider: resolved.provider, model: resolved.model.model }, fn);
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
