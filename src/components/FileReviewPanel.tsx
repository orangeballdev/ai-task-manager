"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Download, Loader2, MessageSquareWarning, ThumbsUp } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { VideoPlayer } from "@/components/VideoPlayer";
import { formatBytes } from "@/lib/storage";

export interface FileReviewDeliverable {
  file: string;
  type: string;
  title?: string;
  notes?: string;
  durationSeconds?: number;
  producedBy?: string | null;
  /** Local File row id, when the deliverable is also kept locally — lets us preview/download it. */
  fileId?: string | null;
  size?: number | null;
  isVideo?: boolean;
  isImage?: boolean;
  /** Poster for a video deliverable — another deliverable's fileId with type "thumbnail". */
  posterFileId?: string | null;
}

export interface FileReviewEntry {
  decision: "approved" | "changes_requested";
  comment?: string | null;
  at: string;
}

/**
 * Per-deliverable review: Approve / Request changes (with a required comment) for each file
 * in a task's output manifest. Only shown for completed tasks sitting in review — see
 * src/lib/file-review.ts (applyFileReviews()) and POST /api/tasks/[id]/file-review.
 */
export function FileReviewPanel({
  taskId,
  deliverables,
  initialReviews,
}: {
  taskId: string;
  deliverables: FileReviewDeliverable[];
  initialReviews: Record<string, FileReviewEntry>;
}) {
  const router = useRouter();
  const [reviews, setReviews] = useState(initialReviews);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [openComment, setOpenComment] = useState<string | null>(null);

  async function submit(file: string, decision: "approved" | "changes_requested", comment?: string) {
    setSubmitting(file);
    try {
      const res = await fetch(`/api/tasks/${taskId}/file-review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files: [{ file, decision, comment }] }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean; error?: string; fileReviews?: Record<string, FileReviewEntry>; allApproved?: boolean; requeued?: boolean;
      };
      if (!res.ok || !data.ok) {
        toast.error(data.error ?? "Failed to record the review.");
        return;
      }
      setReviews(data.fileReviews ?? reviews);
      setOpenComment(null);
      if (data.requeued) {
        toast.success("Changes requested — the task has been re-queued.");
        router.refresh();
      } else if (data.allApproved) {
        toast.success("All deliverables approved — task moved to Done.");
        router.refresh();
      } else {
        toast.success(decision === "approved" ? "Approved" : "Changes requested");
      }
    } catch {
      toast.error("Failed to record the review.");
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {deliverables.map((d) => {
        const review = reviews[d.file];
        const previewUrl = d.fileId ? `/api/files/${d.fileId}/download?inline=1` : null;
        const posterUrl = d.posterFileId ? `/api/files/${d.posterFileId}/download?inline=1` : undefined;
        const downloadUrl = d.fileId ? `/api/files/${d.fileId}/download` : null;
        const busy = submitting === d.file;
        return (
          <div key={d.file} className="min-w-0 rounded-md border border-border p-3 flex flex-col gap-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-medium truncate">{d.title || d.file}</p>
                <p className="text-xs text-muted-foreground font-mono truncate">
                  {d.file}
                  {d.size != null && <span className="ml-1.5">· {formatBytes(d.size)}</span>}
                  {d.producedBy && <span className="ml-1.5">· by {d.producedBy}</span>}
                </p>
                {d.notes && <p className="text-xs text-muted-foreground mt-1 break-words">{d.notes}</p>}
              </div>
              {review && (
                <span
                  className={`shrink-0 inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded-full border ${
                    review.decision === "approved"
                      ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                      : "bg-amber-500/10 text-amber-500 border-amber-500/20"
                  }`}
                  title={review.comment ?? undefined}
                >
                  {review.decision === "approved" ? <CheckCircle2 className="size-3" /> : <MessageSquareWarning className="size-3" />}
                  {review.decision === "approved" ? "Approved" : "Changes requested"}
                </span>
              )}
            </div>

            {previewUrl && d.isVideo && <VideoPlayer src={previewUrl} poster={posterUrl} className="max-h-64 sm:max-h-96 w-full rounded-md bg-black" />}
            {previewUrl && d.isImage && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={previewUrl} alt={d.file} className="max-w-full max-h-64 sm:max-h-96 rounded-md object-contain" />
            )}

            {review?.decision === "changes_requested" && review.comment && (
              <p className="text-xs text-amber-500 bg-amber-500/5 rounded px-2 py-1.5">{review.comment}</p>
            )}

            <div className="flex items-center gap-2 flex-wrap">
              {downloadUrl && (
                <Button variant="outline" size="sm" render={<a href={downloadUrl} />}>
                  <Download className="size-3.5" /> Download
                </Button>
              )}
              <Button
                variant={review?.decision === "approved" ? "secondary" : "outline"}
                size="sm"
                disabled={busy}
                onClick={() => submit(d.file, "approved")}
              >
                {busy ? <Loader2 className="size-3.5 animate-spin" /> : <ThumbsUp className="size-3.5" />}
                Approve
              </Button>
              <Button
                variant={review?.decision === "changes_requested" ? "secondary" : "outline"}
                size="sm"
                disabled={busy}
                onClick={() => setOpenComment(openComment === d.file ? null : d.file)}
              >
                <MessageSquareWarning className="size-3.5" />
                Request changes
              </Button>
            </div>

            {openComment === d.file && (
              <div className="flex flex-col gap-2 pt-1">
                <Textarea
                  autoFocus
                  rows={2}
                  placeholder="What needs to change?"
                  value={commentDrafts[d.file] ?? ""}
                  onChange={(e) => setCommentDrafts((prev) => ({ ...prev, [d.file]: e.target.value }))}
                  disabled={busy}
                  className="text-sm"
                />
                <div className="flex gap-1.5">
                  <Button
                    size="sm"
                    disabled={busy || !(commentDrafts[d.file] ?? "").trim()}
                    onClick={() => submit(d.file, "changes_requested", commentDrafts[d.file])}
                  >
                    {busy ? "Submitting…" : "Submit"}
                  </Button>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => setOpenComment(null)}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
