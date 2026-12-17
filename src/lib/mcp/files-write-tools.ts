// MCP write tools for the Files section: create_folder (mkdir -p by path) and upload_files
// (many local files into one folder). They go through src/lib/files-write-store.ts, the same
// code as /api/v1/files* and the Files page's chunked uploads. MCP can't carry bytes, so
// upload_files returns one curl script; each upload carries its folder and is filed there as
// soon as its last chunk lands, so the script is all the client has to run.
import { McpToolError, argString, type McpToolDefinition } from "./protocol";
import { createUpload, SUGGESTED_UPLOAD_CHUNK_BYTES } from "@/lib/local-uploads";
import { ensureFolderPath, fileUploadIfDestined, resolveWriteFolder } from "@/lib/files-write-store";
import { MAX_BULK_FILES, baseName } from "@/lib/files-write";
import { bulkUploadCurlScript } from "@/lib/upload-script";

type Tool = McpToolDefinition<{ origin: string }>;

const createFolder: Tool = {
  name: "create_folder",
  title: "Create a folder in Files",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Creates a folder in the Files section by path, with any missing parent folders (like mkdir -p), e.g. " +
    "'Footage/2026-12 Lisbon'. Folders that already exist are reused, so it's safe to call again. Not inside " +
    "'Task outputs' or 'Agent tools'. Returns the folder's id and path, and which folders were new.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Folder path from the top level of Files, e.g. 'Footage/2026-12 Lisbon'." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async handler(args) {
    const r = await ensureFolderPath(argString(args, "path", { required: true }));
    if (!r.ok) throw new McpToolError(r.error);
    return r.value;
  },
};

const uploadFiles: Tool = {
  name: "upload_files",
  title: "Upload files into Files",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Uploads files from your machine (videos, photos, documents; any type, up to 50 GB each) into a folder in the " +
    `Files section — up to ${MAX_BULK_FILES} per call. Give the folder by path (made if missing, like create_folder) ` +
    "or id, and each file's local path and exact size in bytes (e.g. from `wc -c < file`, or `stat`). Returns one " +
    "shell script that sends every file in chunks with curl; run it in a shell on the machine that has the files. " +
    "Each file appears in the folder as soon as it has fully arrived (renamed 'name (1).ext' if the name is taken). " +
    "If the script stops, re-run it: it resumes unfinished files and skips finished ones. The upload links expire " +
    "after 24 hours. To give files to a task as input instead, use create_upload.",
  inputSchema: {
    type: "object",
    properties: {
      folderPath: { type: "string", description: "Destination folder path, e.g. 'Footage/2026-12 Lisbon'. Omit both for the top level." },
      folderId: { type: "string", description: "Destination folder id (from list_files / create_folder), instead of folderPath." },
      files: {
        type: "array",
        minItems: 1,
        maxItems: MAX_BULK_FILES,
        items: {
          type: "object",
          properties: {
            filePath: { type: "string", description: "Absolute path of the file on your machine." },
            size: { type: "integer", minimum: 0, description: "Exact size in bytes." },
            name: { type: "string", description: "Name in Files (default: the file's own name)." },
          },
          required: ["filePath", "size"],
          additionalProperties: false,
        },
      },
    },
    required: ["files"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const raw = args.files;
    if (!Array.isArray(raw) || raw.length === 0) throw new McpToolError("'files' must list at least one file.");
    if (raw.length > MAX_BULK_FILES) throw new McpToolError(`At most ${MAX_BULK_FILES} files per call; split the rest into another call.`);
    const files = raw.map((f, i) => {
      const item = (f ?? {}) as Record<string, unknown>;
      const filePath = typeof item.filePath === "string" ? item.filePath.trim() : "";
      if (!filePath) throw new McpToolError(`files[${i}].filePath is required.`);
      const size = item.size;
      if (typeof size !== "number" || !Number.isInteger(size) || size < 0) throw new McpToolError(`files[${i}].size must be a whole number of bytes.`);
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : baseName(filePath);
      return { filePath, size, name };
    });

    const folder = await resolveWriteFolder({ folderId: argString(args, "folderId"), folderPath: argString(args, "folderPath") });
    if (!folder.ok) throw new McpToolError(folder.error);

    const items: { uploadUrl: string; uploadToken: string; filePath: string; size: number }[] = [];
    const uploads: { uploadId: string; name: string; size: number; filePath: string; filed?: boolean }[] = [];
    for (const f of files) {
      const r = await createUpload(f.name, f.size, { withToken: true, filesFolderId: folder.value.id });
      if (!r.ok) throw new McpToolError(`${f.filePath}: ${r.error}`);
      const uploadUrl = `${ctx.origin}/api/v1/uploads/${r.value.id}`;
      // An empty file is complete already; the script then just reports it as done.
      const filed = f.size === 0 ? !!(await fileUploadIfDestined(r.value.id)) : false;
      items.push({ uploadUrl, uploadToken: r.value.uploadToken!, filePath: f.filePath, size: f.size });
      uploads.push({ uploadId: r.value.id, name: r.value.name, size: f.size, filePath: f.filePath, ...(filed && { filed }) });
    }

    return {
      folder: folder.value,
      uploads,
      totalBytes: files.reduce((n, f) => n + f.size, 0),
      script: bulkUploadCurlScript({ items, chunkBytes: SUGGESTED_UPLOAD_CHUNK_BYTES }),
      next:
        "Run the script in a shell (bash or sh) on the machine with the files; for many large files run it in the " +
        "background and check its output. Files show up in the folder as each one finishes — list_files on the folder " +
        "shows progress. If it stops or reports failures, re-run the same script to resume.",
    };
  },
};

export const FILES_WRITE_TOOLS: Tool[] = [createFolder, uploadFiles];
