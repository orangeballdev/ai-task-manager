"use client";
import { useEffect, useState } from "react";
import { KanbanBoard } from "@/components/KanbanBoard";
import { Button } from "@/components/ui/button";
import { fetchJson } from "@/lib/fetch-json";
import type { Task } from "@/lib/types";

/**
 * The task board showing only the tasks this agent owns. All tasks are loaded, and the board
 * filters them, because reordering and "run now" work on positions in the whole queue.
 */
export function AgentBoardTab({ agentId }: { agentId: string }) {
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetchJson<Task[]>("/api/tasks")
      .then((t) => { if (!cancelled) setTasks(t); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [attempt]);

  if (tasks) return <KanbanBoard key={agentId} tasks={tasks} agentId={agentId} />;
  if (failed) {
    return (
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        Couldn&apos;t load the board.
        <Button size="sm" variant="outline" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>Try again</Button>
      </div>
    );
  }
  return <p className="text-sm text-muted-foreground">Loading…</p>;
}
