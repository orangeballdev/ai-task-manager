"use client";

import { useState, useEffect, useRef } from "react";
import { CheckCircle2 } from "lucide-react";
import { MarkdownContent } from "@/components/MarkdownContent";

interface CompletionVerifierProps {
  taskId: string;
}

/**
 * Shows the completion verification result for completed tasks.
 * The trigger button lives in the TaskActionsDropdown; this component
 * listens for the `verify-completion-<taskId>` custom event and then
 * fetches + renders the AI assessment.
 */
export function CompletionVerifier({ taskId }: CompletionVerifierProps) {
  const [loading, setLoading] = useState(false);
  const [assessment, setAssessment] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function verify() {
    if (loading) return;
    setLoading(true);
    setError(null);
    setAssessment(null);
    try {
      const res = await fetch(`/api/tasks/${taskId}/verify`, { method: "POST" });
      const data = await res.json() as { assessment?: string; error?: string };
      if (!res.ok || data.error) {
        throw new Error(data.error ?? "Verification failed");
      }
      setAssessment(data.assessment ?? "No assessment returned.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setLoading(false);
    }
  }

  // Keep a ref so the event handler always calls the latest verify()
  const verifyRef = useRef(verify);
  useEffect(() => { verifyRef.current = verify; });

  // Listen for trigger events dispatched by the Actions dropdown
  useEffect(() => {
    const handler = () => void verifyRef.current();
    const eventName = `verify-completion-${taskId}`;
    window.addEventListener(eventName, handler);
    return () => window.removeEventListener(eventName, handler);
  }, [taskId]);

  // Nothing to show until verification is triggered from the Actions dropdown
  // (the component stays mounted so its event listener is live).
  if (!loading && !assessment && !error) return null;

  if (loading) {
    return (
      <div id={`cv-anchor-${taskId}`} className="flex items-center gap-2 text-sm text-muted-foreground">
        <CheckCircle2 className="size-4 text-green-400 animate-pulse shrink-0" />
        Verifying completion…
      </div>
    );
  }

  return (
    <section className="min-w-0" id={`cv-anchor-${taskId}`}>
      <h3 className="flex items-center gap-2 text-sm font-semibold mb-2">
        <CheckCircle2 className="size-4 text-green-400" />
        Completion Verification
      </h3>

      <div>
        {error ? (
          <div className="rounded-md bg-destructive/10 border border-destructive/30 px-4 py-3 text-sm text-destructive">
            {error}
            <button
              className="ml-3 underline hover:no-underline text-xs touch:min-h-10 touch:px-2"
              onClick={() => void verify()}
            >
              Retry
            </button>
          </div>
        ) : (
          <MarkdownContent content={assessment ?? ""} />
        )}
        <button
          className="mt-4 touch:mt-2 touch:min-h-10 text-xs text-muted-foreground hover:text-foreground underline transition-colors"
          onClick={() => void verify()}
          disabled={loading}
        >
          {loading ? "Re-verifying…" : "Re-verify"}
        </button>
      </div>
    </section>
  );
}
