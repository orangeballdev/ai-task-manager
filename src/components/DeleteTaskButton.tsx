"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { confirmAndDeleteTask } from "@/components/delete-task";

export function DeleteTaskButton({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [deleting, setDeleting] = useState(false);

  async function handleDelete() {
    try {
      const outcome = await confirmAndDeleteTask(taskId, { onStart: () => setDeleting(true) });
      if (outcome.status === "deleted") router.push("/tasks");
      else if (outcome.status === "failed") toast.error(outcome.message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Button variant="destructive" size="sm" onClick={handleDelete} disabled={deleting}>
      <Trash2 />
      {deleting ? "Deleting…" : "Delete"}
    </Button>
  );
}
