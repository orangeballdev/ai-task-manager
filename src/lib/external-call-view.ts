// How a call to an external MCP server is shown to the person approving it: a title that says what
// it's for, and every argument as a labelled field. Nothing is left out and text is never rendered
// as markup, so what is approved is what is shown. Pure and client-safe — unit-tested in
// src/lib/__tests__/external-call-view.test.ts.

/** The assistant chat's tools for connected servers (defined in connected-servers.ts). */
export const LIST_CONNECTED_TOOLS = "list_connected_tools";
export const CALL_CONNECTED_TOOL = "call_connected_tool";

export interface ExternalCallField {
  label: string;
  value: string;
  /** Long or multi-line text: gets its own block instead of a table row. */
  long: boolean;
}

export interface ExternalCallView {
  server: string;
  tool: string;
  fields: ExternalCallField[];
}

const LONG_VALUE_CHARS = 160;
const TITLE_LABEL_CHARS = 120;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** "create_task" / "scheduledFor" → "Create task" / "Scheduled for"; anything unusual stays quoted as it is. */
export function humanizeName(name: string): string {
  if (!/^[\w.-]{1,100}$/.test(name)) return JSON.stringify(name);
  const words = name.replace(/([a-z0-9])([A-Z])(?=[a-z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`).replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

/** "Create task on ai-task-manager: “Re-check the fix”" — the call's own title or name says what it's for. */
export function externalCallTitle(server: string, tool: string, args: Record<string, unknown>): string {
  const own = [args.title, args.name].find((v): v is string => typeof v === "string" && v.trim() !== "")?.replace(/\s+/g, " ").trim();
  const about = own ? `: “${own.length > TITLE_LABEL_CHARS ? `${own.slice(0, TITLE_LABEL_CHARS - 1)}…` : own}”` : "";
  return `${humanizeName(tool)} on ${server}${about}`;
}

/** A whole-minute UTC timestamp, readable ("Fri, 8 Jan 2027, 09:00 UTC"); any other text unchanged. */
function readableText(text: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:00(\.0+)?)?Z$/.test(text)) return text;
  const d = new Date(text);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 16) !== text.slice(0, 16)) return text;
  const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return `${day}, ${text.slice(11, 16)} UTC`;
}

/** One-line text that can't be mistaken for the separators around it; anything else as JSON. */
function inline(v: unknown): string {
  return typeof v === "string" && v !== "" && !/[\r\n\u2028\u2029·]/.test(v) ? v : JSON.stringify(v) ?? "null";
}

function valueText(v: unknown): string {
  if (typeof v === "string") return v === "" ? "(empty)" : readableText(v);
  if (v === true) return "Yes";
  if (v === false) return "No";
  if (v === null || v === undefined) return "(none)";
  if (Array.isArray(v)) {
    if (v.length === 0) return "(none)";
    if (v.every((x) => !isObj(x) && !Array.isArray(x))) return v.map(inline).join("\n");
    if (v.every((x) => isObj(x) && Object.values(x).every((y) => typeof y !== "object" || y === null))) {
      return v.map((x) => Object.entries(x as Record<string, unknown>).map(([k, y]) => `${inline(k)}: ${inline(y)}`).join(" · ")).join("\n");
    }
  }
  return typeof v === "object" ? JSON.stringify(v, null, 2) : String(v);
}

/** Every argument as a field: short ones first, then the long texts, each in the call's order. */
export function externalCallFields(args: Record<string, unknown>): ExternalCallField[] {
  const fields = Object.entries(args).filter(([, v]) => v !== undefined).map(([key, v]) => {
    const value = valueText(v);
    return { label: humanizeName(key), value, long: value.length > LONG_VALUE_CHARS || value.split("\n").length > 4 };
  });
  return [...fields.filter((f) => !f.long), ...fields.filter((f) => f.long)];
}

/** The view of an external_tool request's payload ({ server, tool, args }), or null when it isn't one. */
export function externalCallView(payload: unknown): (ExternalCallView & { title: string }) | null {
  if (!isObj(payload) || typeof payload.server !== "string" || typeof payload.tool !== "string") return null;
  const args = isObj(payload.args) ? payload.args : {};
  return { server: payload.server, tool: payload.tool, title: externalCallTitle(payload.server, payload.tool, args), fields: externalCallFields(args) };
}
