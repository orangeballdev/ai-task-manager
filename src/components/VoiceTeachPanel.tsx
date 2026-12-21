"use client";
// Task page → Result tab, on tasks that wrote external communication (labelled external-comms):
// paste how you'd actually have written it and the difference is proposed as one rule for your
// Voice skill (POST /api/voice/suggestions — it waits in the Inbox for approval).
import { useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { MAX_EDIT_CHARS } from "@/lib/voice";

export function VoiceTeachPanel({ taskId, written }: { taskId: string; written: string }) {
  const [open, setOpen] = useState(false);
  const [before, setBefore] = useState(written.slice(0, MAX_EDIT_CHARS));
  const [after, setAfter] = useState(written.slice(0, MAX_EDIT_CHARS));
  const [busy, setBusy] = useState(false);

  async function propose() {
    setBusy(true);
    try {
      const res = await fetch("/api/voice/suggestions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskId, before, after }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; proposed?: boolean; reason?: string; suggestion?: { rule: string } };
      if (!res.ok) return void toast.error(data.error ?? "Couldn't learn from it");
      if (data.proposed && data.suggestion) {
        toast.success(`Proposed for your voice: “${data.suggestion.rule}” — approve it in the Inbox.`);
        setOpen(false);
      } else toast.message(data.reason ?? "Nothing to learn from that edit.");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>This task wrote in your <Link href="/skills/voice" className="underline underline-offset-2">voice</Link>. Rewrote it yourself?</span>
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}><Sparkles className="size-3.5 mr-1" />Teach my voice</Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="voice-before">As written</Label>
          <Textarea id="voice-before" rows={8} value={before} onChange={(e) => setBefore(e.target.value)} className="text-sm" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="voice-after">How you&apos;d write it</Label>
          <Textarea id="voice-after" rows={8} value={after} onChange={(e) => setAfter(e.target.value)} className="text-sm" autoFocus />
        </div>
      </div>
      <div className="flex gap-2">
        <Button size="sm" onClick={propose} disabled={busy || !before.trim() || !after.trim() || before.trim() === after.trim()}>{busy ? "Thinking…" : "Propose a rule"}</Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
      </div>
    </div>
  );
}
