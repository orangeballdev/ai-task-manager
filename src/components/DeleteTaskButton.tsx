"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { confirmWithOption } from "@/components/ui/confirm-dialog";
import { deleteOutputsOption } from "@/components/delete-outputs-option";

export function DeleteTaskButton({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [deleting, setDeleting] = useState(false);

  const beginDelete = () => setDeleting(true);
  const endDelete = () => setDeleting(false);

  async function handleDelete() {
    const { confirmed, checked: deleteOutputs } = await confirmWithOption({
      title: "Delete task",
      description: "Are you sure you want to delete this task? This cannot be undone.",
      confirmLabel: "Delete",
      variant: "destructive",
      option: await deleteOutputsOption({ ids: [taskId] }, 1),
    });
    if (!confirmed) {
      return;
    }
    beginDelete();
    try {
      const res = await fetch(`/api/tasks/${taskId}${deleteOutputs ? "?deleteOutputs=1" : ""}`, { method: "DELETE" });
      if (res.ok) {
        router.push("/tasks");
      } else {
        toast.error("Failed to delete task. Please try again.");
      }
    } catch {
      toast.error("Failed to delete task. Please try again.");
    } finally {
      endDelete();
    }
  }

  return (
    <Button variant="destructive" size="sm" onClick={handleDelete} disabled={deleting}>
      <Trash2 />
      {deleting ? "Deleting…" : "Delete"}
    </Button>
  );
}
