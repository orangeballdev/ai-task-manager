"use client";

// Preview dialog for files in Files → Agent tools (Library files and files approved from an
// agent's tool request). They aren't File rows, so the /files/[id] page can't show them; this
// plays audio/video, shows images and renders text the same way that page does, streaming
// from the item's own download route (GET /api/library/[id]/download,
// GET /api/agent-tools/packages/[id]/download).
import { useEffect, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FileContentView } from "@/components/FileContentView";
import { VideoPlayer } from "@/components/VideoPlayer";
import { contentTypeFor } from "@/lib/storage";
import { getFileExt } from "@/lib/file-icons";

/** Extensions shown as text (fetched and rendered) rather than offered as a download. */
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "json", "jsonl", "csv", "tsv", "xml", "yaml", "yml", "toml", "ini", "cfg", "conf",
  "srt", "vtt", "log", "html", "htm", "css", "js", "ts", "tsx", "jsx", "py", "sh", "sql", "cube", "fcpxml", "edl",
]);
/** Bigger text files are offered as a download instead of being pulled into the page. */
const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

export type AgentFilePreviewKind = "image" | "video" | "audio" | "text" | "pdf" | null;

/** What kind of inline preview a file gets in the dialog (null = download only). */
export function agentFilePreviewKind(name: string, size: number | null): AgentFilePreviewKind {
  const type = contentTypeFor(name);
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return "audio";
  if (type === "application/pdf") return "pdf";
  if (TEXT_EXTENSIONS.has(getFileExt(name)) && (size == null || size <= TEXT_PREVIEW_MAX_BYTES)) return "text";
  return null;
}

export interface AgentFilePreviewTarget {
  name: string;
  /** Download route (without query); `?inline=1` is added for in-page playback. */
  url: string;
  size: number | null;
  /** Shown under the title: what the file is for. */
  description?: string | null;
}

export function AgentFilePreview({ file, onClose }: { file: AgentFilePreviewTarget | null; onClose: () => void }) {
  return (
    <Dialog open={!!file} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-4xl w-[calc(100vw-2rem)] max-h-[90vh] flex flex-col">
        {file && <PreviewBody key={file.url} file={file} />}
      </DialogContent>
    </Dialog>
  );
}

function PreviewBody({ file }: { file: AgentFilePreviewTarget }) {
  const kind = agentFilePreviewKind(file.name, file.size);
  const inlineUrl = `${file.url}?inline=1`;
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    if (kind !== "text") return;
    let cancelled = false;
    fetch(inlineUrl)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.text();
        if (!cancelled) setText(body);
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [kind, inlineUrl]);

  const download = (
    <a href={file.url} download={file.name} className={buttonVariants({ variant: "outline", size: "sm" })}>
      <Download className="size-3.5" />
      Download
    </a>
  );

  let body: React.ReactNode;
  if (failed || kind === null) {
    body = (
      <div className="flex flex-col items-center justify-center gap-3 py-12 text-muted-foreground">
        <p className="text-sm">
          {failed ? "This file couldn't be loaded or played here." : "Preview isn't available for this file type."}
        </p>
        {download}
      </div>
    );
  } else if (kind === "image") {
    body = (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={inlineUrl} alt={file.name} className="max-w-full max-h-[70vh] mx-auto object-contain" onError={() => setFailed(true)} />
    );
  } else if (kind === "video") {
    body = (
      <div className="bg-black flex justify-center rounded-md overflow-hidden">
        <VideoPlayer src={inlineUrl} className="max-w-full max-h-[70vh]" onError={() => setFailed(true)} />
      </div>
    );
  } else if (kind === "audio") {
    body = (
      // eslint-disable-next-line jsx-a11y/media-has-caption
      <audio controls autoPlay preload="metadata" src={inlineUrl} className="w-full" onError={() => setFailed(true)} />
    );
  } else if (kind === "pdf") {
    body = <iframe src={inlineUrl} title={file.name} className="w-full h-[70vh] rounded-md border border-border bg-white" />;
  } else if (text === null) {
    body = (
      <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Loading…
      </div>
    );
  } else {
    body = <FileContentView content={text} fileName={file.name} showLabel={false} />;
  }

  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="truncate" title={file.name}>{file.name}</DialogTitle>
        {file.description && <p className="text-xs text-muted-foreground whitespace-pre-line">{file.description}</p>}
      </DialogHeader>
      <div className="min-h-0 overflow-auto">{body}</div>
      {!failed && kind !== null && (
        <div className="flex justify-end pt-3">
          <a href={file.url} download={file.name} className={buttonVariants({ variant: "ghost", size: "sm" })}>
            <Download className="size-3.5" />
            Download
          </a>
        </div>
      )}
    </>
  );
}
