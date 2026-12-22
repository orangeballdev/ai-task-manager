"use client";
// Deciding Inbox items from a page: Approve / Reject wait out the undo window before they're sent,
// a reply goes at once, and leaving the page sends whatever is still waiting. Shared by the Inbox
// (InboxClient) and the Approvals tab on an agent's page, so a decision works the same in both.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { UNDO_WINDOW_MS, feedbackProblem, type InboxActionSpec, type InboxItem } from "@/lib/inbox";
import { SHELL_REFRESH_EVENT } from "@/lib/shell";

export type Pending = { spec: InboxActionSpec; feedback: string | null; timer: ReturnType<typeof setTimeout> | null; sending: boolean };

/** Sends read marks (POST /api/inbox/read); the sidebar's unread badge follows. */
export async function postRead(ids: string[], read: boolean): Promise<boolean> {
  if (!ids.length) return true;
  try {
    const res = await fetch("/api/inbox/read", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids, read }) });
    if (res.ok) window.dispatchEvent(new Event(SHELL_REFRESH_EVENT));
    return res.ok;
  } catch {
    return false;
  }
}

/** `onDecided` takes the item off the list; `refresh` reloads it. Both must be stable (useCallback). */
export function useInboxDecisions({ refresh, onDecided }: { refresh: () => void | Promise<void>; onDecided: (id: string) => void }) {
  const router = useRouter();
  const [pending, setPending] = useState<Record<string, Pending>>({});
  const pendingRef = useRef(pending);
  useEffect(() => { pendingRef.current = pending; }, [pending]);

  const send = useCallback(async (item: InboxItem, spec: InboxActionSpec, feedback: string | null, keepalive = false): Promise<boolean> => {
    try {
      const res = await fetch("/api/inbox/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, decision: spec.decision, feedback, alwaysAllow: spec.alwaysAllow }),
        keepalive,
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(out.error ?? "That didn't work");
        // Decided elsewhere meanwhile (the chat, another tab) or gone: show the list as it is now.
        if (res.status === 404 || res.status === 409 || res.status === 422) void refresh();
        return false;
      }
      toast.success(out.message ?? spec.done);
      window.dispatchEvent(new Event(SHELL_REFRESH_EVENT));
      router.refresh();
      return true;
    } catch {
      toast.error("Couldn't reach the server");
      return false;
    }
  }, [router, refresh]);

  const commit = useCallback(async (item: InboxItem) => {
    const p = pendingRef.current[item.id];
    if (!p) return;
    setPending((cur) => ({ ...cur, [item.id]: { ...p, timer: null, sending: true } }));
    const ok = await send(item, p.spec, p.feedback);
    if (ok) onDecided(item.id);
    setPending((cur) => { const next = { ...cur }; delete next[item.id]; return next; });
    if (ok) void refresh();
  }, [send, refresh, onDecided]);

  /** Approve / Reject collapse with Undo and are sent after the undo window; a reply is sent at once. */
  const act = useCallback(async (item: InboxItem, spec: InboxActionSpec, feedback: string): Promise<boolean> => {
    const problem = feedbackProblem(spec, feedback);
    if (problem) { toast.error(problem); return false; }
    const text = spec.feedback === "none" ? null : feedback.trim() || null;
    if (spec.decision === "reply") {
      const ok = await send(item, spec, text);
      // A proposal sent back for changes leaves the list until it's rewritten.
      if (ok && item.kind === "proposal") { onDecided(item.id); void refresh(); }
      return ok;
    }
    const timer = setTimeout(() => void commit(item), UNDO_WINDOW_MS);
    setPending((cur) => ({ ...cur, [item.id]: { spec, feedback: text, timer, sending: false } }));
    return true;
  }, [send, commit, onDecided, refresh]);

  const undo = useCallback((item: InboxItem) => {
    const p = pendingRef.current[item.id];
    if (!p || p.sending) return;
    if (p.timer) clearTimeout(p.timer);
    setPending((cur) => { const next = { ...cur }; delete next[item.id]; return next; });
  }, []);

  // Leaving the page doesn't lose a decision still in its undo window: send it now.
  useEffect(() => {
    const flush = () => {
      for (const [id, p] of Object.entries(pendingRef.current)) {
        if (p.sending || !p.timer) continue;
        clearTimeout(p.timer);
        void fetch("/api/inbox/decide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, decision: p.spec.decision, feedback: p.feedback, alwaysAllow: p.spec.alwaysAllow }), keepalive: true });
      }
    };
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, []);

  return { pending, act, undo };
}
