"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { startImmediately } from "@/components/start-immediately";

export function StartImmediatelyButton({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  async function handleStart() {
    setLoading(true);
    try {
      const outcome = await startImmediately(taskId);
      if (outcome.status !== "cancelled") router.refresh();
    } finally {
      setLoading(false);
    }
  }

  return (
    <Button variant="secondary" size="sm" onClick={handleStart} disabled={loading} title="Start now, ahead of the queue, whatever the limits, schedule or retry wait">
      <Zap className="size-4 mr-1.5" />
      {loading ? "Starting…" : "Start immediately"}
    </Button>
  );
}
