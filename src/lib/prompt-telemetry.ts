/**
 * The prompts sent to models, as OpenTelemetry GenAI content attributes — only while
 * "Record prompts" (Settings → Observability, `otel_prompts`) is on.
 *
 * Pure and unit-tested. Follows the `gen_ai.*` semantic conventions for content capture:
 *  - `gen_ai.system_instructions`: JSON array of parts, e.g. `[{"type":"text","content":"…"}]`
 *  - `gen_ai.input.messages`: JSON array of `{ role, parts: [...] }`
 * Text parts are run through `redactSecrets()` (best effort) and long ones are truncated so a
 * huge prompt can't blow past a backend's attribute size limit. Images, documents and other
 * binary parts are recorded by type only — never their bytes.
 */
import { redactSecrets } from "./tool-arguments";

/** Longest text kept per part; the rest is replaced by a marker saying how much was cut. */
export const MAX_PROMPT_PART_CHARS = 64_000;
/** Most messages kept from one request (the latest ones — a long chat keeps its tail). */
export const MAX_PROMPT_MESSAGES = 50;

export type PromptPart =
  | { type: "text"; content: string }
  | { type: "tool_call"; id?: string; name: string; arguments?: unknown }
  | { type: "tool_call_response"; id?: string; response: string }
  | { type: string; [key: string]: unknown };

export interface PromptMessage {
  role: string;
  parts: PromptPart[];
}

/** A prompt in the convention's shape, before it is serialised. */
export interface PromptRecord {
  system?: PromptPart[];
  messages: PromptMessage[];
}

export function clipPromptText(text: string, max = MAX_PROMPT_PART_CHARS): string {
  const redacted = redactSecrets(text);
  if (redacted.length <= max) return redacted;
  return `${redacted.slice(0, max)}… [truncated ${redacted.length - max} chars]`;
}

function textPart(text: string): PromptPart {
  return { type: "text", content: clipPromptText(text) };
}

/** Any value → readable text (tool results can be strings, block arrays or JSON). */
function asText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((v) => (v && typeof v === "object" && typeof (v as { text?: unknown }).text === "string"
      ? (v as { text: string }).text
      : typeof v === "string" ? v : `[${(v as { type?: string })?.type ?? "content"}]`)).join("\n");
  }
  try { return JSON.stringify(value); } catch { return String(value); }
}

function clipArguments(args: unknown): unknown {
  if (args == null) return undefined;
  const text = typeof args === "string" ? args : asText(args);
  return clipPromptText(text);
}

/** A plain system + user prompt (an agent run, or a one-shot helper call). */
export function textPrompt(system: string | null | undefined, user: string | null | undefined): PromptRecord {
  return {
    ...(system?.trim() ? { system: [textPart(system)] } : {}),
    messages: user?.trim() ? [{ role: "user", parts: [textPart(user)] }] : [],
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

/** One Anthropic content block → a convention part. */
function anthropicPart(block: Loose): PromptPart {
  if (typeof block === "string") return textPart(block);
  switch (block?.type) {
    case "text": return textPart(String(block.text ?? ""));
    case "tool_use": return { type: "tool_call", id: block.id, name: String(block.name ?? ""), arguments: clipArguments(block.input) };
    case "tool_result": return { type: "tool_call_response", id: block.tool_use_id, response: clipPromptText(asText(block.content)) };
    case "thinking": case "redacted_thinking": return { type: "reasoning" };
    default: return { type: String(block?.type ?? "unknown") };
  }
}

/** The prompt of an Anthropic Messages API request (`system` + `messages`). */
export function anthropicPrompt(params: { system?: Loose; messages?: Loose[] | null }): PromptRecord {
  const system = params.system == null
    ? undefined
    : typeof params.system === "string"
      ? (params.system.trim() ? [textPart(params.system)] : undefined)
      : Array.isArray(params.system) ? params.system.map(anthropicPart) : undefined;
  const messages = (params.messages ?? []).slice(-MAX_PROMPT_MESSAGES).map((m: Loose) => ({
    role: String(m?.role ?? "user"),
    parts: typeof m?.content === "string" ? [textPart(m.content)] : Array.isArray(m?.content) ? m.content.map(anthropicPart) : [],
  }));
  return { ...(system?.length ? { system } : {}), messages };
}

/** One OpenAI chat content part → a convention part. */
function openaiPart(part: Loose): PromptPart {
  if (typeof part === "string") return textPart(part);
  if (part?.type === "text") return textPart(String(part.text ?? ""));
  return { type: String(part?.type ?? "unknown") };
}

function openaiContent(content: Loose): PromptPart[] {
  if (content == null) return [];
  if (typeof content === "string") return content ? [textPart(content)] : [];
  if (Array.isArray(content)) return content.map(openaiPart);
  return [];
}

/** The prompt of an OpenAI Chat Completions request; system/developer messages become system instructions. */
export function openaiPrompt(params: { messages?: Loose[] | null }): PromptRecord {
  const system: PromptPart[] = [];
  const messages: PromptMessage[] = [];
  for (const m of params.messages ?? []) {
    if (m?.role === "system" || m?.role === "developer") {
      system.push(...openaiContent(m.content));
      continue;
    }
    const parts = openaiContent(m?.content);
    if (m?.role === "tool") {
      messages.push({ role: "tool", parts: [{ type: "tool_call_response", id: m.tool_call_id, response: clipPromptText(asText(m.content)) }] });
      continue;
    }
    for (const call of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
      parts.push({ type: "tool_call", id: call?.id, name: String(call?.function?.name ?? ""), arguments: clipArguments(call?.function?.arguments) });
    }
    messages.push({ role: String(m?.role ?? "user"), parts });
  }
  return { ...(system.length ? { system } : {}), messages: messages.slice(-MAX_PROMPT_MESSAGES) };
}

/** Span/log attributes for a prompt: `gen_ai.system_instructions` and `gen_ai.input.messages`. */
export function promptAttributes(p: PromptRecord): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (p.system?.length) attrs["gen_ai.system_instructions"] = JSON.stringify(p.system);
  if (p.messages.length) attrs["gen_ai.input.messages"] = JSON.stringify(p.messages);
  return attrs;
}

/** Readable text of a prompt's last user message — the body of the prompt log record. */
export function promptLogBody(p: PromptRecord): string {
  for (let i = p.messages.length - 1; i >= 0; i--) {
    const m = p.messages[i];
    if (m.role !== "user") continue;
    const text = m.parts
      .map((part) => (part.type === "text" ? (part as { content: string }).content : `[${part.type}]`))
      .join("\n");
    if (text.trim()) return text;
  }
  return "(no user message)";
}
