/** Notion tools (API version 2022-06-28). Only pages shared with the integration are visible. */
import { McpToolError } from "@/lib/mcp/protocol";
import { clampPageSize, contentWindow, snippet } from "../limits";
import { FULL_SCHEMA, MAX_CHARS_SCHEMA, OFFSET_SCHEMA, q, type ConnectorToolContext, type ConnectorToolDef } from "./types";

export const NOTION_API = "https://api.notion.com/v1";
export const NOTION_VERSION = "2022-06-28";
const MAX_NOTION_PAGE = 25;
/** Block fetches per page read (each up to 100 blocks), across nesting levels. */
const MAX_BLOCK_REQUESTS = 12;
const MAX_DEPTH = 2;
/** Notion caps a rich-text item at 2000 characters and a request at 100 blocks. */
const RICH_TEXT_MAX = 2000;
const MAX_NEW_BLOCKS = 100;

type RichText = { plain_text?: string; text?: { content?: string } }[];
// Notion objects are deeply polymorphic; read them loosely.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type NotionObj = Record<string, any>;

export function richText(rt: RichText | undefined): string {
  return (rt ?? []).map((t) => t.plain_text ?? t.text?.content ?? "").join("");
}

/** A property value as plain text (or a small JSON value). */
export function propertyValue(p: NotionObj): unknown {
  switch (p?.type) {
    case "title": return richText(p.title);
    case "rich_text": return snippet(richText(p.rich_text), 500);
    case "number": return p.number;
    case "select": return p.select?.name ?? null;
    case "status": return p.status?.name ?? null;
    case "multi_select": return (p.multi_select ?? []).map((s: NotionObj) => s.name);
    case "date": return p.date ? (p.date.end ? `${p.date.start} → ${p.date.end}` : p.date.start) : null;
    case "checkbox": return p.checkbox;
    case "url": return p.url;
    case "email": return p.email;
    case "phone_number": return p.phone_number;
    case "people": return (p.people ?? []).map((u: NotionObj) => u.name ?? u.id);
    case "relation": return (p.relation ?? []).map((r: NotionObj) => r.id);
    case "files": return (p.files ?? []).map((f: NotionObj) => f.name);
    case "created_time": return p.created_time;
    case "last_edited_time": return p.last_edited_time;
    case "created_by": return p.created_by?.name ?? p.created_by?.id;
    case "last_edited_by": return p.last_edited_by?.name ?? p.last_edited_by?.id;
    case "unique_id": return p.unique_id ? `${p.unique_id.prefix ? `${p.unique_id.prefix}-` : ""}${p.unique_id.number}` : null;
    case "formula": return p.formula?.[p.formula?.type] ?? null;
    case "rollup": return p.rollup?.type === "array" ? `${(p.rollup.array ?? []).length} items` : p.rollup?.[p.rollup?.type] ?? null;
    default: return null;
  }
}

export function flattenProperties(props: NotionObj | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(props ?? {})) out[name] = propertyValue(p as NotionObj);
  return out;
}

/** The title of a page or database object. */
export function notionTitle(obj: NotionObj): string {
  if (obj.object === "database") return richText(obj.title) || "(untitled)";
  for (const p of Object.values(obj.properties ?? {}) as NotionObj[]) if (p?.type === "title") return richText(p.title) || "(untitled)";
  return "(untitled)";
}

/** One block as a line of markdown-ish text. */
export function blockText(b: NotionObj): string {
  const t = b.type as string;
  const v = b[t] ?? {};
  const text = richText(v.rich_text);
  switch (t) {
    case "paragraph": return text;
    case "heading_1": return `# ${text}`;
    case "heading_2": return `## ${text}`;
    case "heading_3": return `### ${text}`;
    case "bulleted_list_item": return `- ${text}`;
    case "numbered_list_item": return `1. ${text}`;
    case "to_do": return `- [${v.checked ? "x" : " "}] ${text}`;
    case "toggle": return `▸ ${text}`;
    case "quote": return `> ${text}`;
    case "callout": return `> ${v.icon?.emoji ? `${v.icon.emoji} ` : ""}${text}`;
    case "code": return `\`\`\`${v.language ?? ""}\n${text}\n\`\`\``;
    case "divider": return "---";
    case "child_page": return `[page: ${v.title ?? "untitled"}] (id ${b.id})`;
    case "child_database": return `[database: ${v.title ?? "untitled"}] (id ${b.id})`;
    case "bookmark": case "embed": case "link_preview": return v.url ? `<${v.url}>` : "";
    case "table_row": return `| ${(v.cells ?? []).map((c: RichText) => richText(c)).join(" | ")} |`;
    case "equation": return v.expression ?? "";
    case "image": case "file": case "pdf": case "video": case "audio": {
      const caption = richText(v.caption);
      return `[${t}${caption ? `: ${caption}` : ""}]`;
    }
    case "link_to_page": return `[link to ${v.page_id ?? v.database_id ?? "page"}]`;
    default: return text;
  }
}

/** Plain text → Notion blocks: `#`/`##`/`###` headings, `- ` bullets, `1. ` numbers, paragraphs. */
export function textToBlocks(text: string): NotionObj[] {
  const chunks = (s: string) => {
    const out: NotionObj[] = [];
    for (let i = 0; i < s.length || i === 0; i += RICH_TEXT_MAX) out.push({ type: "text", text: { content: s.slice(i, i + RICH_TEXT_MAX) } });
    return out;
  };
  const blocks: NotionObj[] = [];
  const paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: chunks(paragraph.join("\n")) } });
    paragraph.length = 0;
  };
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^(#{1,3})\s+(.*)$/.exec(line);
    if (m) {
      flush();
      const type = `heading_${m[1].length}`;
      blocks.push({ object: "block", type, [type]: { rich_text: chunks(m[2]) } });
    } else if (/^\s*[-*]\s+/.test(line)) {
      flush();
      blocks.push({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: chunks(line.replace(/^\s*[-*]\s+/, "")) } });
    } else if (/^\s*\d+[.)]\s+/.test(line)) {
      flush();
      blocks.push({ object: "block", type: "numbered_list_item", numbered_list_item: { rich_text: chunks(line.replace(/^\s*\d+[.)]\s+/, "")) } });
    } else if (!line.trim()) {
      flush();
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return blocks;
}

async function readBlocks(ctx: ConnectorToolContext, blockId: string): Promise<{ lines: string[]; complete: boolean }> {
  const lines: string[] = [];
  let requests = 0;
  let complete = true;
  const walk = async (id: string, depth: number) => {
    let cursor: string | undefined;
    do {
      if (requests >= MAX_BLOCK_REQUESTS) {
        complete = false;
        return;
      }
      requests++;
      const res = await ctx.api.json<{ results?: NotionObj[]; has_more?: boolean; next_cursor?: string | null }>(
        `${NOTION_API}/blocks/${encodeURIComponent(id)}/children`,
        { query: { page_size: 100, start_cursor: cursor } },
      );
      for (const b of res.results ?? []) {
        const line = blockText(b);
        if (line) lines.push(`${"  ".repeat(depth)}${line}`);
        if (b.has_children && depth < MAX_DEPTH && !["child_page", "child_database"].includes(b.type)) await walk(b.id, depth + 1);
      }
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
  };
  await walk(blockId, 0);
  return { lines, complete };
}

function summarizeResult(o: NotionObj) {
  return {
    id: o.id,
    object: o.object,
    title: snippet(notionTitle(o), 200),
    url: o.url,
    lastEdited: o.last_edited_time,
    ...(o.parent?.type && { parent: o.parent[o.parent.type] === true ? o.parent.type : `${o.parent.type}:${o.parent[o.parent.type]}` }),
    ...(o.archived && { archived: true }),
  };
}

function requireId(args: Record<string, unknown>, key: string): string {
  const v = typeof args[key] === "string" ? (args[key] as string).trim() : "";
  if (!v) throw new McpToolError(`'${key}' is required.`);
  // Accept a full Notion URL and pull the id out of it.
  const fromUrl = /([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i.exec(v);
  return fromUrl ? fromUrl[1] : v;
}

export const NOTION_TOOLS: ConnectorToolDef[] = [
  {
    name: "notion_search",
    connector: "notion",
    action: "search",
    title: "Search Notion",
    description: "Search the pages and databases shared with the integration by title. Returns ids, titles and links; read with notion_read_page / notion_query_database. Paginated (max 25).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text in the title. Empty = everything shared, most recently edited first." },
        filter: { type: "string", enum: ["page", "database"], description: "Only pages or only databases." },
        pageSize: { type: "integer", minimum: 1, maximum: MAX_NOTION_PAGE },
        cursor: { type: "string", description: "nextCursor from the previous call." },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const res = await ctx.api.json<{ results?: NotionObj[]; has_more?: boolean; next_cursor?: string | null }>(`${NOTION_API}/search`, {
        method: "POST",
        body: {
          ...(query && { query }),
          ...((args.filter === "page" || args.filter === "database") && { filter: { property: "object", value: args.filter } }),
          sort: { direction: "descending", timestamp: "last_edited_time" },
          page_size: clampPageSize(args.pageSize, 10, MAX_NOTION_PAGE),
          ...(typeof args.cursor === "string" && args.cursor && { start_cursor: args.cursor }),
        },
      });
      const results = (res.results ?? []).map(summarizeResult);
      return {
        result: { query, count: results.length, results, ...(res.has_more && res.next_cursor && { nextCursor: res.next_cursor }) },
        summary: `query ${q(query || "(all)")} → ${results.length} results`,
      };
    },
  },
  {
    name: "notion_read_page",
    connector: "notion",
    action: "read_page",
    title: "Read a Notion page",
    description: "Read a page: its properties and its content as markdown-ish text (nested blocks to two levels). Default: an excerpt; pass full: true (and offset) for more. Accepts a page id or URL.",
    inputSchema: {
      type: "object",
      properties: { pageId: { type: "string", description: "Page id or URL. Required." }, full: FULL_SCHEMA, offset: OFFSET_SCHEMA, maxChars: MAX_CHARS_SCHEMA },
      required: ["pageId"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const pageId = requireId(args, "pageId");
      const page = await ctx.api.json<NotionObj>(`${NOTION_API}/pages/${encodeURIComponent(pageId)}`);
      const { lines, complete } = await readBlocks(ctx, pageId);
      const content = contentWindow(lines.join("\n"), { full: args.full === true, offset: args.offset, maxChars: args.maxChars });
      return {
        result: {
          ...summarizeResult(page),
          properties: flattenProperties(page.properties),
          content,
          ...(!complete && { contentNote: "Very long page: only the first part of its blocks was read." }),
        },
        summary: `page ${pageId} (${content.content.length}/${content.totalChars} chars)`,
      };
    },
  },
  {
    name: "notion_query_database",
    connector: "notion",
    action: "query_database",
    title: "Query a Notion database",
    description:
      "List rows of a database with their properties as plain values. Optional Notion `filter` and `sorts` objects are passed through " +
      "(see the Notion API). The first page also returns the database's property schema. Paginated (max 25 rows).",
    inputSchema: {
      type: "object",
      properties: {
        databaseId: { type: "string", description: "Database id or URL. Required." },
        filter: { type: "object", description: "Notion database query filter object." },
        sorts: { type: "array", items: { type: "object" }, description: "Notion sorts array." },
        pageSize: { type: "integer", minimum: 1, maximum: MAX_NOTION_PAGE },
        cursor: { type: "string" },
      },
      required: ["databaseId"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const databaseId = requireId(args, "databaseId");
      const cursor = typeof args.cursor === "string" && args.cursor ? args.cursor : undefined;
      let schema: Record<string, string> | undefined;
      let title: string | undefined;
      if (!cursor) {
        const db = await ctx.api.json<NotionObj>(`${NOTION_API}/databases/${encodeURIComponent(databaseId)}`);
        title = notionTitle(db);
        schema = Object.fromEntries(Object.entries(db.properties ?? {}).map(([k, v]) => [k, (v as NotionObj).type]));
      }
      const res = await ctx.api.json<{ results?: NotionObj[]; has_more?: boolean; next_cursor?: string | null }>(
        `${NOTION_API}/databases/${encodeURIComponent(databaseId)}/query`,
        {
          method: "POST",
          body: {
            page_size: clampPageSize(args.pageSize, 10, MAX_NOTION_PAGE),
            ...(cursor && { start_cursor: cursor }),
            ...(args.filter && typeof args.filter === "object" ? { filter: args.filter } : {}),
            ...(Array.isArray(args.sorts) && { sorts: args.sorts }),
          },
        },
      );
      const rows = (res.results ?? []).map((r) => ({ id: r.id, url: r.url, lastEdited: r.last_edited_time, properties: flattenProperties(r.properties) }));
      return {
        result: {
          databaseId,
          ...(title && { title }),
          ...(schema && { schema }),
          count: rows.length,
          rows,
          ...(res.has_more && res.next_cursor && { nextCursor: res.next_cursor }),
        },
        summary: `database ${databaseId} → ${rows.length} rows`,
      };
    },
  },
  {
    name: "notion_create_page",
    connector: "notion",
    action: "create_page",
    capability: "edit_pages",
    title: "Create a Notion page",
    description:
      "Create a page under a parent page or as a row of a database. content is plain text (lines starting #, ##, ### become headings; - bullets; 1. numbered). " +
      "For database rows pass other columns as Notion `properties` objects.",
    inputSchema: {
      type: "object",
      properties: {
        parentPageId: { type: "string", description: "Parent page id or URL." },
        parentDatabaseId: { type: "string", description: "Database id or URL (creates a row)." },
        title: { type: "string", description: "Page title. Required." },
        content: { type: "string", description: "Page body as plain text." },
        properties: { type: "object", description: "Extra Notion property values (database rows)." },
      },
      required: ["title"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) throw new McpToolError("'title' is required.");
      const hasPage = typeof args.parentPageId === "string" && args.parentPageId.trim();
      const hasDb = typeof args.parentDatabaseId === "string" && args.parentDatabaseId.trim();
      if (Boolean(hasPage) === Boolean(hasDb)) throw new McpToolError("Pass exactly one of 'parentPageId' or 'parentDatabaseId'.");
      const blocks = typeof args.content === "string" ? textToBlocks(args.content) : [];
      if (blocks.length > MAX_NEW_BLOCKS) throw new McpToolError(`The content makes ${blocks.length} blocks; Notion takes at most ${MAX_NEW_BLOCKS} per request. Create the page with less and add the rest with notion_update_page appendContent.`);
      const extra = args.properties && typeof args.properties === "object" && !Array.isArray(args.properties) ? (args.properties as NotionObj) : {};
      let parent: NotionObj;
      let properties: NotionObj;
      const titleValue = [{ type: "text", text: { content: title.slice(0, RICH_TEXT_MAX) } }];
      if (hasDb) {
        const databaseId = requireId(args, "parentDatabaseId");
        const db = await ctx.api.json<NotionObj>(`${NOTION_API}/databases/${encodeURIComponent(databaseId)}`);
        const titleProp = Object.entries(db.properties ?? {}).find(([, v]) => (v as NotionObj).type === "title")?.[0] ?? "Name";
        parent = { database_id: databaseId };
        properties = { ...extra, [titleProp]: { title: titleValue } };
      } else {
        parent = { page_id: requireId(args, "parentPageId") };
        properties = { title: { title: titleValue } };
      }
      const page = await ctx.api.json<NotionObj>(`${NOTION_API}/pages`, {
        method: "POST",
        body: { parent, properties, ...(blocks.length && { children: blocks }) },
      });
      return {
        result: { created: true, id: page.id, url: page.url },
        summary: `created page ${page.id} under ${hasDb ? "database" : "page"} ${Object.values(parent)[0]} (${blocks.length} blocks)`,
      };
    },
  },
  {
    name: "notion_update_page",
    connector: "notion",
    action: "update_page",
    capability: "edit_pages",
    title: "Update a Notion page",
    description: "Update a page's properties (Notion `properties` objects, plus `title` as a shortcut) and/or append plain-text content to the end of the page. Doesn't delete content.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "Page id or URL. Required." },
        title: { type: "string", description: "New title." },
        properties: { type: "object", description: "Notion property values to set." },
        appendContent: { type: "string", description: "Plain text to append (same format as notion_create_page content)." },
      },
      required: ["pageId"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const pageId = requireId(args, "pageId");
      const props: NotionObj = args.properties && typeof args.properties === "object" && !Array.isArray(args.properties) ? { ...(args.properties as NotionObj) } : {};
      if (typeof args.title === "string" && args.title.trim()) {
        const page = await ctx.api.json<NotionObj>(`${NOTION_API}/pages/${encodeURIComponent(pageId)}`);
        const titleProp = Object.entries(page.properties ?? {}).find(([, v]) => (v as NotionObj).type === "title")?.[0] ?? "title";
        props[titleProp] = { title: [{ type: "text", text: { content: args.title.trim().slice(0, RICH_TEXT_MAX) } }] };
      }
      const blocks = typeof args.appendContent === "string" ? textToBlocks(args.appendContent) : [];
      if (Object.keys(props).length === 0 && blocks.length === 0) throw new McpToolError("Nothing to update: pass title, properties or appendContent.");
      if (blocks.length > MAX_NEW_BLOCKS) throw new McpToolError(`appendContent makes ${blocks.length} blocks; at most ${MAX_NEW_BLOCKS} per call.`);
      if (Object.keys(props).length) {
        await ctx.api.json(`${NOTION_API}/pages/${encodeURIComponent(pageId)}`, { method: "PATCH", body: { properties: props } });
      }
      if (blocks.length) {
        await ctx.api.json(`${NOTION_API}/blocks/${encodeURIComponent(pageId)}/children`, { method: "PATCH", body: { children: blocks } });
      }
      return {
        result: { updated: true, id: pageId, propertiesSet: Object.keys(props), blocksAppended: blocks.length },
        summary: `updated page ${pageId} (${Object.keys(props).length} properties, ${blocks.length} blocks appended)`,
      };
    },
  },
];
