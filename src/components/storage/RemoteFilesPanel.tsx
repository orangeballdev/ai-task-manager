"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Copy, ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { formatBytes, isVideoName } from "@/lib/storage";

interface RemoteFile {
  path: string;
  key: string;
  size: number;
  etag?: string | null;
  contentType?: string | null;
  local?: boolean;
  s3Uri: string;
  consoleUrl: string | null;
}

interface RemoteFilesResponse {
  connectionId: string;
  bucket: string;
  prefix: string;
  files: RemoteFile[];
}

function isImage(contentType: string | null | undefined): boolean {
  return /^image\//.test(contentType ?? "");
}

export function RemoteFilesPanel({ taskId }: { taskId: string }) {
  const [data, setData] = useState<RemoteFilesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/tasks/${taskId}/remote-files`);
        const json = await res.json();
        if (!cancelled && res.ok) setData(json);
      } catch {
        /* no remote outputs — render nothing */
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [taskId]);

  async function previewUrlFor(file: RemoteFile): Promise<string> {
    if (previewUrls[file.path]) return previewUrls[file.path];
    const res = await fetch(`/api/tasks/${taskId}/remote-files?path=${encodeURIComponent(file.path)}&json=1`);
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || "Failed to get a download link");
    setPreviewUrls((prev) => ({ ...prev, [file.path]: json.url }));
    return json.url as string;
  }

  function downloadHref(file: RemoteFile): string {
    return `/api/tasks/${taskId}/remote-files?path=${encodeURIComponent(file.path)}`;
  }

  async function copyUri(file: RemoteFile) {
    try {
      await navigator.clipboard.writeText(file.s3Uri);
      toast.success("Copied S3 URI");
    } catch {
      toast.error("Failed to copy");
    }
  }

  if (loading) {
    return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Loading remote outputs…</div>;
  }
  if (!data || data.files.length === 0) return null;

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm font-medium break-all">Remote outputs ({data.bucket})</p>
      <div className="flex flex-col gap-3">
        {data.files.map((file) => (
          <RemoteFileRow key={file.path} file={file} downloadHref={downloadHref(file)} previewUrlFor={previewUrlFor} onCopy={() => copyUri(file)} />
        ))}
      </div>
    </div>
  );
}

function RemoteFileRow({
  file,
  downloadHref,
  previewUrlFor,
  onCopy,
}: {
  file: RemoteFile;
  downloadHref: string;
  previewUrlFor: (file: RemoteFile) => Promise<string>;
  onCopy: () => void;
}) {
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const video = isVideoName(file.path);
  const image = isImage(file.contentType);

  useEffect(() => {
    if (!video && !image) return;
    let cancelled = false;
    previewUrlFor(file).then((url) => { if (!cancelled) setMediaUrl(url); }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path]);

  return (
    <div className="min-w-0 rounded-md border border-border p-3 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 text-sm font-mono truncate" title={file.path}>{file.path}</span>
        <span className="text-xs text-muted-foreground shrink-0">{formatBytes(file.size)}</span>
      </div>
      {video && mediaUrl && (
        <video controls preload="metadata" className="w-full max-h-64 sm:max-h-96 rounded-md bg-black" src={mediaUrl} />
      )}
      {image && mediaUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={mediaUrl} alt={file.path} className="max-w-full max-h-64 sm:max-h-96 rounded-md object-contain" />
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" render={<a href={downloadHref} />}>Download</Button>
        <Button variant="ghost" size="sm" onClick={onCopy}>
          <Copy className="size-3.5" /> Copy S3 URI
        </Button>
        {file.consoleUrl && (
          <Button variant="ghost" size="sm" render={<a href={file.consoleUrl} target="_blank" rel="noopener noreferrer" />}>
            <ExternalLink className="size-3.5" /> Open in bucket
          </Button>
        )}
      </div>
    </div>
  );
}
