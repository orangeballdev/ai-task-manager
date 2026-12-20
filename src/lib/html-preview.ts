// Which HTML files the Files page can preview, and how. Pure, so it is unit-tested.
//
// Small text outputs keep their HTML inline in File.content; anything larger (e.g. a
// self-contained page with base64 images, over task-files-runtime's 2 MB inline limit) is
// stored on disk with File.content = null. Both kinds open in the same sandboxed HtmlViewer
// (FileContentView): the on-disk ones are fetched first, up to HTML_PREVIEW_MAX_BYTES.

/** Largest HTML file the Files page fetches and renders in its sandboxed viewer. */
export const HTML_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;

const HTML_EXTENSIONS = new Set(["html", "htm", "xhtml"]);
const HTML_MIME_TYPES = new Set(["text/html", "application/xhtml+xml"]);

/** True for .html/.htm/.xhtml files, or rows stored with an HTML MIME type — whatever task or workload made them. */
export function isHtmlFile(name: string, mimeType?: string | null): boolean {
  const dot = name.lastIndexOf(".");
  const ext = dot === -1 ? "" : name.slice(dot + 1).trim().toLowerCase();
  if (HTML_EXTENSIONS.has(ext)) return true;
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  return HTML_MIME_TYPES.has(mime);
}

export type HtmlPreviewMode =
  /** File.content holds the HTML: render it directly. */
  | "inline"
  /** Stored on disk/as a blob: fetch it, then render it. */
  | "fetch"
  /** Over HTML_PREVIEW_MAX_BYTES: offer download / open in a new tab instead. */
  | "too-large";

/** How the Files page should preview a file, or null when it isn't HTML. */
export function htmlPreviewMode(
  file: { name: string; mimeType?: string | null; size?: number | null; content: string | null },
  maxBytes = HTML_PREVIEW_MAX_BYTES,
): HtmlPreviewMode | null {
  if (!isHtmlFile(file.name, file.mimeType)) return null;
  if (file.content !== null) return "inline";
  if (typeof file.size === "number" && file.size > maxBytes) return "too-large";
  return "fetch";
}

/**
 * Headers that keep user/agent-made documents isolated from the app when a browser renders
 * them (e.g. Files → "Open in new tab" on an HTML output). `sandbox allow-scripts` gives the
 * page an opaque origin — like the Files preview's <iframe sandbox="allow-scripts"> — so its
 * scripts can run but can't reach the app's cookies, storage or API as the signed-in user.
 */
export function documentSecurityHeaders(mimeType: string): Record<string, string> {
  const mime = mimeType.split(";")[0].trim().toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml" || mime === "image/svg+xml") {
    return { "Content-Security-Policy": "sandbox allow-scripts", "X-Content-Type-Options": "nosniff" };
  }
  return {};
}
