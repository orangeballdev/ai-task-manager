"use client";

// The task page's copy of the board card's "Column" picker: moves a finished task
// between In Review and Done (the PATCH the board sends on a drag or a pick; moving
// to Done records a human_review evaluation). Only that transition is user-editable:
// To Do / In Progress follow the worker-owned status (see EDITABLE_COLUMNS in
// KanbanBoard.tsx), so the page only renders this when the task is in one of the two.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type ReviewColumn = "in_review" | "done";

const LABELS: Record<ReviewColumn, string> = { in_review: "In Review", done: "Done" };

export function BoardColumnSelect({ taskId, column }: { taskId: string; column: ReviewColumn }) {
  const router = useRouter();
  const [value, setValue] = useState<ReviewColumn>(column);
  const [busy, setBusy] = useState(false);

  async function move(next: ReviewColumn) {
    if (next === value) return;
    const previous = value;
    setValue(next);
    setBusy(true);
    try {
      const res = await fetch(`/api/tasks/${taskId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewStatus: next }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({})) as { error?: string }).error || "Failed to update task");
      toast.success(next === "done" ? "Marked as done" : "Reopened for review");
      router.refresh();
    } catch (err) {
      setValue(previous);
      toast.error(err instanceof Error ? err.message : "Failed to update task");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      <span className="text-xs text-muted-foreground">Column</span>
      <Select value={value} disabled={busy} onValueChange={(v) => move(v as ReviewColumn)}>
        <SelectTrigger size="sm" className="w-28" aria-label="Board column">
          <SelectValue>{(v: ReviewColumn) => LABELS[v]}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="in_review">{LABELS.in_review}</SelectItem>
          <SelectItem value="done">{LABELS.done}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}
