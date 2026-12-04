// What kind of file something is, for the Files views' icons and the list view's "Kind"
// column (Finder-style: "PNG image", "MP4 video", "Folder"). Pure — the icons themselves are
// in file-icons.tsx.

export type FileKind =
  | "folder"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "markdown"
  | "document"
  | "text"
  | "subtitles"
  | "spreadsheet"
  | "presentation"
  | "slideshow"
  | "code"
  | "data"
  | "archive"
  | "font"
  | "database"
  | "model"
  | "executable"
  | "other";

const EXTENSIONS: Record<Exclude<FileKind, "folder" | "other" | "slideshow">, string[]> = {
  image: ["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "heic", "heif", "avif", "bmp", "tif", "tiff", "psd"],
  video: ["mp4", "m4v", "mov", "mkv", "webm", "avi", "wmv", "flv", "mpg", "mpeg", "3gp", "mts", "m2ts", "ogv", "mxf", "prores"],
  audio: ["mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "aif", "aiff", "wma", "mid", "midi", "caf"],
  pdf: ["pdf"],
  markdown: ["md", "mdx", "markdown"],
  document: ["doc", "docx", "odt", "pages", "rtf", "epub"],
  text: ["txt", "log", "text"],
  subtitles: ["srt", "vtt", "ass", "ssa", "sub"],
  spreadsheet: ["csv", "tsv", "xls", "xlsx", "ods", "numbers"],
  presentation: ["ppt", "pptx", "key", "odp"],
  code: [
    "ts", "tsx", "js", "jsx", "mjs", "cjs",
    "py", "rb", "go", "rs", "java", "kt", "swift", "php",
    "c", "cpp", "h", "hpp", "cs", "scala",
    "html", "htm", "css", "scss", "sass", "less",
    "sh", "bash", "zsh", "ps1",
    "sql", "graphql", "gql", "prisma",
    "vue", "svelte", "astro",
    "ex", "exs", "zig", "nim", "lua",
  ],
  data: ["json", "jsonl", "yaml", "yml", "toml", "xml", "ini", "env", "cube", "lut"],
  archive: ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst"],
  font: ["ttf", "otf", "woff", "woff2"],
  database: ["db", "sqlite", "sqlite3"],
  model: ["safetensors", "pt", "pth", "th", "onnx", "ckpt", "gguf", "bin", "h5", "tflite"],
  executable: ["exe", "app", "dmg", "appimage", "deb", "rpm", "msi", "pkg"],
};

const KIND_BY_EXT = new Map<string, FileKind>();
for (const [kind, exts] of Object.entries(EXTENSIONS)) {
  for (const ext of exts) KIND_BY_EXT.set(ext, kind as FileKind);
}

/** Lowercase extension without the dot ("" when there is none; ".env" → "env"). */
export function getFileExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

export interface KindInput {
  name: string;
  isFolder?: boolean;
  ext?: string;
  mimeType?: string | null;
}

export function getFileKind({ name, isFolder, ext, mimeType }: KindInput): FileKind {
  if (isFolder) return "folder";
  if (name.endsWith(".slides.md") || (ext ?? getFileExt(name)) === "slides") return "slideshow";
  const byExt = KIND_BY_EXT.get(ext ?? getFileExt(name));
  if (byExt) return byExt;
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("font/")) return "font";
  if (mime === "text/markdown") return "markdown";
  if (mime.startsWith("text/")) return "text";
  return "other";
}

const KIND_NOUN: Partial<Record<FileKind, string>> = {
  image: "image",
  video: "video",
  audio: "audio",
  pdf: "document",
  markdown: "document",
  document: "document",
  text: "text",
  subtitles: "subtitles",
  spreadsheet: "spreadsheet",
  presentation: "presentation",
  code: "source",
  data: "file",
  archive: "archive",
  font: "font",
  database: "database",
  model: "model weights",
  executable: "installer",
};

/** Finder-style "Kind" column text, e.g. "PNG image", "MP4 video", "Folder". */
export function getFileKindLabel(input: KindInput): string {
  const kind = getFileKind(input);
  if (kind === "folder") return "Folder";
  if (kind === "slideshow") return "Slideshow";
  const ext = (input.ext ?? getFileExt(input.name)).toUpperCase();
  if (kind === "markdown") return "Markdown document";
  if (kind === "text" && ext === "TXT") return "Plain text";
  const noun = KIND_NOUN[kind];
  if (!ext) return noun ? noun[0]!.toUpperCase() + noun.slice(1) : "Document";
  return `${ext} ${noun ?? "file"}`;
}
