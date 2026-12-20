/** Google Drive tools (Drive API v3). Docs/Slides export as text, Sheets as CSV. */
import path from "path";
import crypto from "crypto";
import { McpToolError } from "@/lib/mcp/protocol";
import { clampPageSize, contentWindow } from "../limits";
import { FULL_SCHEMA, MAX_CHARS_SCHEMA, OFFSET_SCHEMA, PAGE_SIZE_SCHEMA, q, type ConnectorToolDef } from "./types";

const BASE = "https://www.googleapis.com/drive/v3";
const UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const FILE_FIELDS = "id,name,mimeType,modifiedTime,size,webViewLink,parents,owners(displayName,emailAddress)";
/** Most we download to turn into text (exports included). */
const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
/** Multipart upload limit. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

interface DriveFile {
  id: string;
  name?: string;
  mimeType?: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
  parents?: string[];
  owners?: { displayName?: string; emailAddress?: string }[];
}

/** Google-native types and what they export to. */
export const EXPORT_FORMATS: Record<string, { mime: string; label: string }> = {
  "application/vnd.google-apps.document": { mime: "text/plain", label: "text" },
  "application/vnd.google-apps.spreadsheet": { mime: "text/csv", label: "CSV (first sheet)" },
  "application/vnd.google-apps.presentation": { mime: "text/plain", label: "text" },
};

/** Export formats the agent may ask for instead of the default. */
const ALTERNATIVE_EXPORTS: Record<string, string> = {
  markdown: "text/markdown",
  html: "text/html",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  text: "text/plain",
};

export function isTextMime(mime: string | undefined): boolean {
  if (!mime) return false;
  return mime.startsWith("text/") || /(json|xml|csv|yaml|javascript|typescript|markdown|x-sh|sql)/.test(mime);
}

/** Escape a value for a Drive `q` string literal. */
export function driveQuote(v: string): string {
  return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function summarizeFile(f: DriveFile) {
  return {
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    modifiedTime: f.modifiedTime,
    ...(f.size && { size: Number(f.size) }),
    ...(f.owners?.[0] && { owner: f.owners[0].displayName ?? f.owners[0].emailAddress }),
    link: f.webViewLink,
    ...(f.mimeType === "application/vnd.google-apps.folder" && { folder: true }),
  };
}

async function listFiles(ctx: Parameters<ConnectorToolDef["handler"]>[1], qExpr: string, args: Record<string, unknown>, orderBy?: string) {
  const res = await ctx.api.json<{ files?: DriveFile[]; nextPageToken?: string }>(`${BASE}/files`, {
    query: {
      q: qExpr,
      pageSize: clampPageSize(args.pageSize),
      pageToken: typeof args.pageToken === "string" ? args.pageToken : undefined,
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      orderBy,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    },
  });
  const files = (res.files ?? []).map(summarizeFile);
  return { count: files.length, files, ...(res.nextPageToken && { nextPageToken: res.nextPageToken }) };
}

function buildMultipart(metadata: Record<string, unknown>, data: Buffer, mimeType: string): { body: Buffer; contentType: string } {
  const boundary = `ctm-${crypto.randomBytes(12).toString("hex")}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".html": "text/html",
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const CONVERT_TO: Record<string, string> = {
  document: "application/vnd.google-apps.document",
  spreadsheet: "application/vnd.google-apps.spreadsheet",
};

export const GOOGLE_DRIVE_TOOLS: ConnectorToolDef[] = [
  {
    name: "drive_search_files",
    connector: "google-drive",
    action: "search_files",
    title: "Search Google Drive",
    description:
      "Search files by text in their name or content (or a raw Drive query via rawQuery, e.g. \"mimeType = 'application/vnd.google-apps.spreadsheet'\"). " +
      "Returns metadata only; read content with drive_read_file. Paginated.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to find in file names and contents." },
        nameContains: { type: "string", description: "Only files whose name contains this." },
        mimeType: { type: "string", description: "Only this MIME type." },
        modifiedAfter: { type: "string", description: "Only files modified after this ISO date." },
        rawQuery: { type: "string", description: "A Drive API `q` expression, combined with the others with `and`." },
        pageSize: PAGE_SIZE_SCHEMA,
        pageToken: { type: "string" },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const parts = ["trashed = false"];
      if (typeof args.query === "string" && args.query.trim()) parts.push(`fullText contains ${driveQuote(args.query.trim())}`);
      if (typeof args.nameContains === "string" && args.nameContains.trim()) parts.push(`name contains ${driveQuote(args.nameContains.trim())}`);
      if (typeof args.mimeType === "string" && args.mimeType.trim()) parts.push(`mimeType = ${driveQuote(args.mimeType.trim())}`);
      if (typeof args.modifiedAfter === "string" && args.modifiedAfter.trim()) {
        if (Number.isNaN(Date.parse(args.modifiedAfter))) throw new McpToolError("'modifiedAfter' must be an ISO date.");
        parts.push(`modifiedTime > ${driveQuote(new Date(args.modifiedAfter).toISOString())}`);
      }
      if (typeof args.rawQuery === "string" && args.rawQuery.trim()) parts.push(`(${args.rawQuery.trim()})`);
      const hasFullText = parts.some((p) => p.startsWith("fullText"));
      // Drive can't sort a fullText search; order the rest by most recently modified.
      const result = await listFiles(ctx, parts.join(" and "), args, hasFullText ? undefined : "modifiedTime desc");
      return { result, summary: `query ${q(args.query ?? args.nameContains ?? args.rawQuery ?? "(any)")} → ${result.count} files` };
    },
  },
  {
    name: "drive_list_files",
    connector: "google-drive",
    action: "list_files",
    title: "List a Drive folder",
    description: "List the files in a folder (default: My Drive's root), most recently modified first. Paginated.",
    inputSchema: {
      type: "object",
      properties: { folderId: { type: "string", description: "Folder id (default 'root')." }, pageSize: PAGE_SIZE_SCHEMA, pageToken: { type: "string" } },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const folderId = typeof args.folderId === "string" && args.folderId.trim() ? args.folderId.trim() : "root";
      const result = await listFiles(ctx, `${driveQuote(folderId)} in parents and trashed = false`, args, "folder,modifiedTime desc");
      return { result: { folderId, ...result }, summary: `folder ${folderId} → ${result.count} files` };
    },
  },
  {
    name: "drive_read_file",
    connector: "google-drive",
    action: "read_file",
    title: "Read a Drive file",
    description:
      "Read a file's content as text: Google Docs and Slides export as plain text, Sheets as CSV (first sheet), other text files as is. " +
      "Binary files (PDF, images, Office) return metadata only. Default: an excerpt; pass full: true (and offset) for more. " +
      "format can request another export: markdown, html, csv, tsv or text.",
    inputSchema: {
      type: "object",
      properties: {
        fileId: { type: "string", description: "File id. Required." },
        format: { type: "string", enum: Object.keys(ALTERNATIVE_EXPORTS), description: "Export format for Google Docs/Sheets/Slides." },
        full: FULL_SCHEMA,
        offset: OFFSET_SCHEMA,
        maxChars: MAX_CHARS_SCHEMA,
      },
      required: ["fileId"],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const fileId = typeof args.fileId === "string" ? args.fileId.trim() : "";
      if (!fileId) throw new McpToolError("'fileId' is required.");
      const meta = await ctx.api.json<DriveFile>(`${BASE}/files/${encodeURIComponent(fileId)}`, { query: { fields: FILE_FIELDS, supportsAllDrives: true } });
      const file = summarizeFile(meta);
      const native = meta.mimeType ? EXPORT_FORMATS[meta.mimeType] : undefined;
      let text: string;
      let as: string;
      let cut = false;
      if (native) {
        const mime = typeof args.format === "string" && ALTERNATIVE_EXPORTS[args.format] ? ALTERNATIVE_EXPORTS[args.format] : native.mime;
        const res = await ctx.api.text(`${BASE}/files/${encodeURIComponent(fileId)}/export`, { query: { mimeType: mime }, maxBytes: MAX_DOWNLOAD_BYTES });
        text = res.text;
        cut = res.truncated;
        as = mime;
      } else if (isTextMime(meta.mimeType)) {
        const res = await ctx.api.text(`${BASE}/files/${encodeURIComponent(fileId)}`, { query: { alt: "media", supportsAllDrives: true }, maxBytes: MAX_DOWNLOAD_BYTES });
        text = res.text;
        cut = res.truncated;
        as = meta.mimeType ?? "text/plain";
      } else {
        return {
          result: { file, readable: false, note: `This ${meta.mimeType ?? "file"} can't be read as text by this tool. Use its link or ask the user for a text export.` },
          summary: `file ${fileId} metadata only (${meta.mimeType})`,
        };
      }
      const content = contentWindow(text, { full: args.full === true, offset: args.offset, maxChars: args.maxChars });
      return {
        result: { file, exportedAs: as, ...(cut && { downloadTruncated: `Only the first ${MAX_DOWNLOAD_BYTES} bytes were downloaded.` }), content },
        summary: `file ${fileId} as ${as} (${content.content.length}/${content.totalChars} chars)`,
      };
    },
  },
  {
    name: "drive_upload_file",
    connector: "google-drive",
    action: "upload_file",
    capability: "upload",
    title: "Upload a file to Drive",
    description:
      "Upload a new file to Google Drive: either a file from your workspace (path, relative to the workspace root, e.g. output/report.md) " +
      "or text content. convertTo: 'document' or 'spreadsheet' turns it into a Google Doc/Sheet. Max 5 MB. Never overwrites existing files.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path of the file to upload." },
        content: { type: "string", description: "Text to upload instead of a file." },
        name: { type: "string", description: "File name in Drive (default: the file's name). Required with content." },
        folderId: { type: "string", description: "Folder to put it in (default: My Drive root). With the upload permission Google only lets this app write into folders it created, so other folders may be refused." },
        mimeType: { type: "string", description: "MIME type (default: from the extension)." },
        convertTo: { type: "string", enum: Object.keys(CONVERT_TO) },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      let data: Buffer;
      let name = typeof args.name === "string" ? args.name.trim() : "";
      if (typeof args.path === "string" && args.path.trim()) {
        if (!ctx.readWorkspaceFile) throw new McpToolError("This run has no workspace to upload files from; pass 'content' instead.");
        const file = await ctx.readWorkspaceFile(args.path.trim(), MAX_UPLOAD_BYTES);
        data = file.data;
        name ||= file.name;
      } else if (typeof args.content === "string") {
        data = Buffer.from(args.content, "utf8");
        if (!name) throw new McpToolError("'name' is required when uploading 'content'.");
      } else {
        throw new McpToolError("Pass 'path' (a workspace file) or 'content'.");
      }
      if (data.length > MAX_UPLOAD_BYTES) throw new McpToolError(`The file is ${data.length} bytes; the limit is ${MAX_UPLOAD_BYTES}.`);
      const mimeType = typeof args.mimeType === "string" && args.mimeType.trim()
        ? args.mimeType.trim()
        : MIME_BY_EXT[path.extname(name).toLowerCase()] ?? (typeof args.content === "string" ? "text/plain" : "application/octet-stream");
      const convert = typeof args.convertTo === "string" ? CONVERT_TO[args.convertTo] : undefined;
      const metadata = {
        name,
        ...(typeof args.folderId === "string" && args.folderId.trim() && { parents: [args.folderId.trim()] }),
        ...(convert && { mimeType: convert }),
      };
      const mp = buildMultipart(metadata, data, mimeType);
      const created = await ctx.api.raw<DriveFile>(`${UPLOAD_BASE}/files`, {
        method: "POST",
        query: { uploadType: "multipart", fields: FILE_FIELDS, supportsAllDrives: true },
        headers: { "Content-Type": mp.contentType },
        body: mp.body,
      });
      return {
        result: { uploaded: true, file: summarizeFile(created) },
        summary: `uploaded ${q(name, 80)} (${data.length} bytes) as ${created.id}`,
      };
    },
  },
];
