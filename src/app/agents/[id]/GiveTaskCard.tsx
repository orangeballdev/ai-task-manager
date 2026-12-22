"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Send } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { GivenAgentTask } from "@/lib/agents-store";

/** Hand the agent one task directly, without waking it for a cycle. */
export function GiveTaskCard({ agentId, agentName, onCreated }: { agentId: string; agentName: string; onCreated: () => void }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [reportOnly, setReportOnly] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/agents/${agentId}/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: text, ...(reportOnly ? { outputType: "result" } : {}) }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(out.error ?? "Couldn't create the task");
        return;
      }
      const task = out as GivenAgentTask;
      const repos = task.repos.map((r) => r.alias).join(", ");
      toast.success(repos ? `Task queued in ${repos}` : "Task queued without a repository", {
        action: { label: "Open", onClick: () => router.push(`/tasks/${task.id}`) },
      });
      setText("");
      onCreated();
    } catch {
      toast.error("Couldn't create the task");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>Give it a task</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={submit} className="flex flex-col gap-3 text-sm">
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            aria-label={`One-off task for ${agentName}`}
            placeholder={`What should ${agentName} do? Name a repository to work in it.`}
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={reportOnly} onChange={(e) => setReportOnly(e.target.checked)} />
              Only report back, don&apos;t change code
            </label>
            <Button type="submit" disabled={busy || !text.trim()}><Send className="size-4" /> Start task</Button>
          </div>
          <p className="text-muted-foreground">Starts right away with the agent&apos;s instructions, memory and repositories, and counts toward its token limits.</p>
        </form>
      </CardContent>
    </Card>
  );
}
