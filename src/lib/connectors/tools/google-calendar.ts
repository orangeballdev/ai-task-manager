/** Google Calendar tools (Calendar API v3). */
import { McpToolError } from "@/lib/mcp/protocol";
import { clampPageSize, snippet } from "../limits";
import { PAGE_SIZE_SCHEMA, q, type ConnectorToolDef } from "./types";

const BASE = "https://www.googleapis.com/calendar/v3";
const DAY = 24 * 60 * 60 * 1000;

interface GEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  organizer?: { email?: string; displayName?: string };
  attendees?: { email?: string; responseStatus?: string }[];
  recurringEventId?: string;
}

function parseTime(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) throw new McpToolError(`'${name}' must be an ISO-8601 date or date-time.`);
  return new Date(v).toISOString();
}

export function summarizeEvent(e: GEvent, includeDescription = false) {
  return {
    id: e.id,
    summary: e.summary ?? "(no title)",
    start: e.start?.dateTime ?? e.start?.date ?? null,
    end: e.end?.dateTime ?? e.end?.date ?? null,
    allDay: Boolean(e.start?.date && !e.start?.dateTime),
    ...(e.location && { location: snippet(e.location, 120) }),
    ...(e.organizer?.email && { organizer: e.organizer.email }),
    ...(e.attendees?.length && { attendees: e.attendees.length }),
    ...(e.status && e.status !== "confirmed" && { status: e.status }),
    ...(e.description && { description: includeDescription ? snippet(e.description, 2000) : snippet(e.description, 160) }),
    ...(e.recurringEventId && { recurring: true }),
    link: e.htmlLink,
  };
}

async function listEvents(args: Record<string, unknown>, ctx: Parameters<ConnectorToolDef["handler"]>[1], defaults: { pastDays: number; futureDays: number }) {
  const now = (ctx.now?.() ?? new Date()).getTime();
  const calendarId = typeof args.calendarId === "string" && args.calendarId.trim() ? args.calendarId.trim() : "primary";
  const timeMin = parseTime(args.timeMin, "timeMin") ?? new Date(now - defaults.pastDays * DAY).toISOString();
  const timeMax = parseTime(args.timeMax, "timeMax") ?? new Date(now + defaults.futureDays * DAY).toISOString();
  if (timeMax <= timeMin) throw new McpToolError("'timeMax' must be after 'timeMin'.");
  const pageSize = clampPageSize(args.pageSize, 25, 50);
  const res = await ctx.api.json<{ items?: GEvent[]; nextPageToken?: string; timeZone?: string }>(
    `${BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      query: {
        singleEvents: true,
        orderBy: "startTime",
        timeMin,
        timeMax,
        maxResults: pageSize,
        q: typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined,
        pageToken: typeof args.pageToken === "string" ? args.pageToken : undefined,
      },
    },
  );
  const events = (res.items ?? []).map((e) => summarizeEvent(e, args.includeDescription === true));
  return {
    calendarId,
    timeMin,
    timeMax,
    timeZone: res.timeZone,
    count: events.length,
    events,
    ...(res.nextPageToken && { nextPageToken: res.nextPageToken }),
  };
}

const RANGE_PROPS = {
  calendarId: { type: "string", description: "Calendar id (default 'primary'; see calendar_list_calendars)." },
  timeMin: { type: "string", description: "Start of the range, ISO-8601." },
  timeMax: { type: "string", description: "End of the range, ISO-8601." },
  pageSize: PAGE_SIZE_SCHEMA,
  pageToken: { type: "string", description: "nextPageToken from the previous call." },
  includeDescription: { type: "boolean", description: "Include longer event descriptions (default: a short snippet)." },
};

export const GOOGLE_CALENDAR_TOOLS: ConnectorToolDef[] = [
  {
    name: "calendar_list_calendars",
    connector: "google-calendar",
    action: "list_calendars",
    title: "List calendars",
    description: "List the calendars of the connected Google account (id, name, whether it's primary).",
    inputSchema: { type: "object", properties: { pageToken: { type: "string" } }, additionalProperties: false },
    async handler(args, ctx) {
      const res = await ctx.api.json<{ items?: { id: string; summary?: string; primary?: boolean; accessRole?: string; timeZone?: string }[]; nextPageToken?: string }>(
        `${BASE}/users/me/calendarList`,
        { query: { maxResults: 50, pageToken: typeof args.pageToken === "string" ? args.pageToken : undefined } },
      );
      const calendars = (res.items ?? []).map((c) => ({ id: c.id, name: c.summary, primary: Boolean(c.primary), accessRole: c.accessRole, timeZone: c.timeZone }));
      return { result: { calendars, ...(res.nextPageToken && { nextPageToken: res.nextPageToken }) }, summary: `${calendars.length} calendars` };
    },
  },
  {
    name: "calendar_list_events",
    connector: "google-calendar",
    action: "list_events",
    title: "List calendar events",
    description: "List events in a date range (default: the next 7 days), soonest first. Recurring events are expanded. Paginated: pass nextPageToken for more.",
    inputSchema: { type: "object", properties: RANGE_PROPS, additionalProperties: false },
    async handler(args, ctx) {
      const result = await listEvents(args, ctx, { pastDays: 0, futureDays: 7 });
      return { result, summary: `${result.count} events ${result.timeMin.slice(0, 10)}…${result.timeMax.slice(0, 10)}` };
    },
  },
  {
    name: "calendar_search_events",
    connector: "google-calendar",
    action: "search_events",
    title: "Search calendar events",
    description: "Search events by text (title, description, location, attendees) in a date range (default: 30 days back to 90 days ahead).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Text to search for. Required." }, ...RANGE_PROPS },
      required: ["query"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      if (typeof args.query !== "string" || !args.query.trim()) throw new McpToolError("'query' is required.");
      const result = await listEvents(args, ctx, { pastDays: 30, futureDays: 90 });
      return { result, summary: `query ${q(args.query)} → ${result.count} events` };
    },
  },
  {
    name: "calendar_create_event",
    connector: "google-calendar",
    action: "create_event",
    capability: "create_events",
    title: "Create a calendar event",
    description: "Create an event. Attendees are NOT emailed an invitation. Use an ISO date-time for timed events or YYYY-MM-DD for all-day ones.",
    inputSchema: {
      type: "object",
      properties: {
        calendarId: { type: "string", description: "Calendar id (default 'primary')." },
        summary: { type: "string", description: "Title. Required." },
        start: { type: "string", description: "Start: ISO date-time, or YYYY-MM-DD for an all-day event. Required." },
        end: { type: "string", description: "End: ISO date-time, or YYYY-MM-DD (exclusive) for all-day. Required." },
        timeZone: { type: "string", description: "IANA time zone for the times, e.g. Europe/London." },
        description: { type: "string" },
        location: { type: "string" },
        attendees: { type: "array", items: { type: "string" }, description: "Attendee email addresses (not notified)." },
      },
      required: ["summary", "start", "end"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      if (!summary) throw new McpToolError("'summary' is required.");
      const when = (v: unknown, name: string) => {
        if (typeof v !== "string" || !v.trim()) throw new McpToolError(`'${name}' is required.`);
        const s = v.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { date: s };
        if (Number.isNaN(Date.parse(s))) throw new McpToolError(`'${name}' must be an ISO date-time or YYYY-MM-DD.`);
        return { dateTime: s, ...(typeof args.timeZone === "string" && args.timeZone && { timeZone: args.timeZone }) };
      };
      const calendarId = typeof args.calendarId === "string" && args.calendarId.trim() ? args.calendarId.trim() : "primary";
      const attendees = Array.isArray(args.attendees) ? args.attendees.filter((a): a is string => typeof a === "string" && a.includes("@")) : [];
      const created = await ctx.api.json<GEvent>(`${BASE}/calendars/${encodeURIComponent(calendarId)}/events`, {
        method: "POST",
        query: { sendUpdates: "none" },
        body: {
          summary,
          start: when(args.start, "start"),
          end: when(args.end, "end"),
          ...(typeof args.description === "string" && { description: args.description }),
          ...(typeof args.location === "string" && { location: args.location }),
          ...(attendees.length > 0 && { attendees: attendees.map((email) => ({ email })) }),
        },
      });
      return {
        result: { created: true, event: summarizeEvent(created) },
        summary: `created event ${created.id} on ${calendarId} (${created.start?.dateTime ?? created.start?.date ?? "?"})`,
      };
    },
  },
];
