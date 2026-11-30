"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Code2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

interface HandoffDraft {
  workload: "coding";
  outputType: "repository";
  title: string;
  description: string;
  context: string;
  repos: { alias: string; url: string; branch: string | null }[];
  contextFiles: { repoAlias: string; path: string }[];
  sourceTaskId: string;
}

/**
 * "Implement this design" on a completed design task: fetches the pre-filled coding-task
 * draft (GET /api/tasks/[id]/implement-design), creates it, and jumps straight to the new
 * task. The design files themselves are copied into its workspace by the worker (see
 * src/lib/design-handoff.ts / design-handoff-runtime.ts), so nothing else is needed here.
 */
export function ImplementDesignButton({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  async function run() {
    setLoading(true);
    try {
      const draftRes = await fetch(`/api/tasks/${taskId}/implement-design`);
      const draft = (await draftRes.json().catch(() => ({}))) as HandoffDraft & { error?: string };
      if (!draftRes.ok) {
        toast.error(draft.error ?? "Couldn't prepare an implementation task for this design.");
        return;
      }
      const createRes = await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      const created = (await createRes.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!createRes.ok || !created.id) {
        toast.error(created.error ?? "Failed to create the implementation task.");
        return;
      }
      toast.success("Implementation task created");
      router.push(`/tasks/${created.id}`);
    } catch {
      toast.error("Failed to create the implementation task.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <Button variant="secondary" size="sm" onClick={run} disabled={loading}>
      {loading ? <Loader2 className="size-4 mr-1.5 animate-spin" /> : <Code2 className="size-4 mr-1.5" />}
      Implement this design
    </Button>
  );
}
