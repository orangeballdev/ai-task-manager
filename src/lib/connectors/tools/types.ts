/**
 * Shared shapes for connector tools. A tool's handler gets a `ConnectorApi` that is
 * already authorized for one connected account (the token is added, refreshed and
 * retried on 401 by the runtime — handlers never see it), so the handlers are pure
 * request/response mapping and can be unit-tested with a fake API.
 */
import type { ToolInputSchema } from "@/lib/mcp/protocol";
import type { ConnectorTypeId } from "../registry";

/** Query parameters; an array repeats the parameter (`a=1&a=2`). Undefined/null are left out. */
export type QueryParams = Record<string, string | number | boolean | string[] | undefined | null>;

export interface ApiRequest {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  query?: QueryParams;
  /** JSON body (serialized by the runtime). */
  body?: unknown;
}

export interface RawRequest {
  method: "POST" | "PATCH" | "PUT";
  query?: QueryParams;
  headers: Record<string, string>;
  body: Buffer | string;
}

export interface TextResponse {
  text: string;
  contentType: string;
  /** True when the body was longer than maxBytes and was cut. */
  truncated: boolean;
}

export interface ConnectorApi {
  /** JSON request; throws ConnectorApiError on a non-2xx response. */
  json<T = unknown>(url: string, req?: ApiRequest): Promise<T>;
  /** GET a body as text (file downloads / exports), read up to `maxBytes`. */
  text(url: string, req?: ApiRequest & { maxBytes?: number }): Promise<TextResponse>;
  /** Request with a raw body (multipart uploads); JSON response. */
  raw<T = unknown>(url: string, req: RawRequest): Promise<T>;
}

export class ConnectorApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ConnectorApiError";
  }
}

export interface ConnectorToolContext {
  api: ConnectorApi;
  /**
   * Reads a file from the agent's workspace (for uploads). Resolves inside the
   * workspace only; throws for paths outside it. Absent when the run has no workspace.
   */
  readWorkspaceFile?: (relativePath: string, maxBytes: number) => Promise<{ data: Buffer; name: string }>;
  now?: () => Date;
}

/** What a handler returns: the result for the agent and a one-line, secret-free audit summary. */
export interface ConnectorToolOutput {
  result: unknown;
  /** Short description for the task log (counts, ids, queries cut short — never content). */
  summary: string;
}

export interface ConnectorToolDef {
  /** MCP tool name, e.g. "gmail_search_messages". */
  name: string;
  connector: ConnectorTypeId;
  /** Action name for the audit log, e.g. "search_messages". */
  action: string;
  title: string;
  description: string;
  inputSchema: ToolInputSchema;
  /** Write capability this tool needs (absent = read-only tool). */
  capability?: string;
  handler: (args: Record<string, unknown>, ctx: ConnectorToolContext) => Promise<ConnectorToolOutput>;
}

/** Common schema fragments. */
export const PAGE_SIZE_SCHEMA = { type: "integer", minimum: 1, maximum: 50, description: "Results per page (default 10, max 50)." };
export const FULL_SCHEMA = { type: "boolean", description: "true = return the full content (windowed, up to 40,000 characters per call). Default: a short excerpt." };
export const OFFSET_SCHEMA = { type: "integer", minimum: 0, description: "Character offset to continue reading from (use the nextOffset of the previous call)." };
export const MAX_CHARS_SCHEMA = { type: "integer", minimum: 100, maximum: 40000, description: "Max characters of content to return." };

/** Quote a user value for an audit summary: short, one line. */
export function q(value: unknown, max = 60): string {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return `"${s.length > max ? `${s.slice(0, max - 1)}…` : s}"`;
}
