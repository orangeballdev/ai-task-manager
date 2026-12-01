import type { LucideIcon } from "lucide-react";
import {
  Folder,
  File as FileIcon,
  FileText,
  FileCode,
  FileJson,
  FileBox,
  FileSpreadsheet,
  Image as ImageIcon,
  Archive,
  Monitor,
  Film,
  Music,
  Presentation,
  Type,
  Database,
  Package,
} from "lucide-react";
import { getFileExt, getFileKind, type FileKind } from "@/lib/file-kinds";

export { getFileExt, getFileKind, getFileKindLabel } from "@/lib/file-kinds";

export const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs",
  "py", "rb", "go", "rs", "java", "kt", "swift", "php",
  "c", "cpp", "h", "hpp", "cs", "scala",
  "html", "htm", "css", "scss", "sass", "less",
  "sh", "bash", "zsh", "ps1",
  "sql", "graphql", "gql", "prisma",
  "vue", "svelte", "astro",
  "ex", "exs", "zig", "nim", "lua",
]);

export const MARKDOWN_EXTENSIONS = new Set(["md", "mdx", "markdown"]);
export const JSON_EXTENSIONS = new Set(["json", "yaml", "yml", "toml", "xml"]);
export const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico"]);
export const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "gz", "bz2", "7z", "rar"]);
export const SLIDESHOW_EXTENSIONS = new Set(["slides"]);

/** Icon + colour per kind of file (see src/lib/file-kinds.ts for the extension lists). */
export const KIND_ICONS: Record<FileKind, { icon: LucideIcon; color: string }> = {
  folder: { icon: Folder, color: "text-amber-400" },
  image: { icon: ImageIcon, color: "text-purple-400" },
  video: { icon: Film, color: "text-sky-400" },
  audio: { icon: Music, color: "text-rose-400" },
  pdf: { icon: FileText, color: "text-red-400" },
  markdown: { icon: FileText, color: "text-blue-400" },
  document: { icon: FileText, color: "text-blue-500" },
  text: { icon: FileText, color: "text-muted-foreground" },
  subtitles: { icon: FileText, color: "text-teal-400" },
  spreadsheet: { icon: FileSpreadsheet, color: "text-emerald-400" },
  presentation: { icon: Presentation, color: "text-orange-400" },
  slideshow: { icon: Monitor, color: "text-pink-400" },
  code: { icon: FileCode, color: "text-green-400" },
  data: { icon: FileJson, color: "text-orange-400" },
  archive: { icon: Archive, color: "text-red-400" },
  font: { icon: Type, color: "text-slate-400" },
  database: { icon: Database, color: "text-cyan-400" },
  model: { icon: FileBox, color: "text-violet-400" },
  executable: { icon: Package, color: "text-muted-foreground" },
  other: { icon: FileIcon, color: "text-muted-foreground" },
};

interface IconEntry {
  name: string;
  type?: "file" | "directory";
  ext?: string;
  mimeType?: string | null;
}

/**
 * A coloured lucide icon for a file or folder, picked by its kind (extension, else MIME type):
 * folders amber, images purple, video sky, audio rose, code green, …
 */
export function getFileIcon(entry: IconEntry, size = "size-5") {
  const kind = getFileKind({
    name: entry.name ?? "",
    isFolder: entry.type === "directory",
    ext: entry.ext ?? getFileExt(entry.name ?? ""),
    mimeType: entry.mimeType,
  });
  const { icon: Icon, color } = KIND_ICONS[kind];
  return <Icon className={`${size} ${color} shrink-0`} />;
}
