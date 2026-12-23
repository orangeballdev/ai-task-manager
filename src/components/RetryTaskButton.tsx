"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, RotateCcw, PencilLine } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import type { AIProvider } from "@/lib/types";

export function RetryTaskButton({
  taskId,
  currentProviderId,
  description,
  context,
}: {
  taskId: string;
  currentProviderId?: string | null;
  description?: string;
  context?: string | null;
}) {
  const router = useRouter();
  const [providers, setProviders] = useState<AIProvider[]>([]);
  const [loading, setLoading] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [editedDescription, setEditedDescription] = useState(description ?? "");
  const [editedContext, setEditedContext] = useState(context ?? "");
  const panelRef = useRef<HTMLDivElement>(null);
  const openingEditRef = useRef(false);
  // Which edge of the trigger the edit panel hugs. Recomputed on open, so a trigger near the edge
  // of a narrow window doesn't push the panel off-screen.
  const [editAlign, setEditAlign] = useState<"left" | "right">("left");

  useEffect(() => {
    fetch("/api/providers")
      .then((r) => r.json())
      .then((data: AIProvider[]) => setProviders(data.filter((p) => p.isEnabled)))
      .catch(() => {});
  }, []);

  // Keep editable fields in sync when props change (e.g. page navigates).
  // Adjusted during render rather than in an effect, so there's no stale frame.
  const [syncedProps, setSyncedProps] = useState({ description, context });
  if (syncedProps.description !== description || syncedProps.context !== context) {
    setSyncedProps({ description, context });
    setEditedDescription(description ?? "");
    setEditedContext(context ?? "");
  }

  // Close panel when clicking outside
  useEffect(() => {
    if (!editMode) return;
    const handler = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setEditMode(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [editMode]);

  // Keep the "retry with edits" panel on-screen on tablets and narrow windows. (On a phone it
  // spans the screen instead, see its classes.)
  useEffect(() => {
    if (!editMode) return;
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.right > window.innerWidth) {
      setEditAlign("right");
    } else if (rect.left < 0) {
      setEditAlign("left");
    }
  }, [editMode]);

  async function retry(providerId?: string) {
    setLoading(true);
    try {
      const res = await fetch(`/api/tasks/${taskId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: "pending",
          nextRetryAt: null,
          retryCount: 1,
          ...(providerId !== undefined ? { aiProviderId: providerId } : {}),
        }),
      });
      if (res.ok) {
        router.refresh();
      }
    } finally {
      setLoading(false);
    }
  }

  async function retryWithEdits() {
    if (!editedDescription.trim()) return;
    setLoading(true);
    setEditMode(false);
    try {
      const res = await fetch(`/api/tasks/${taskId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: "pending",
          nextRetryAt: null,
          retryCount: 1,
          description: editedDescription.trim(),
          context: editedContext.trim() || null,
        }),
      });
      if (res.ok) {
        router.refresh();
      }
    } finally {
      setLoading(false);
    }
  }

  // Providers other than the current one
  const alternateProviders = providers.filter((p) => p.id !== currentProviderId);
  const hasDropdown = alternateProviders.length > 0 || description !== undefined;

  return (
    <div className="flex items-center gap-1">
      <Button variant="secondary" size="sm" disabled={loading} onClick={() => void retry()} aria-label="Retry task" title="Retry task, continuing from existing work">
        <RotateCcw />
        Retry
      </Button>

      {hasDropdown && (
        <DropdownMenu
          onOpenChange={(open) => {
            if (!open) return;
            openingEditRef.current = false;
            setEditMode(false);
          }}
        >
          <DropdownMenuTrigger
            disabled={loading}
            aria-label="More retry options"
            title="More retry options"
            className={buttonVariants({ variant: "ghost", size: "sm" }) + " px-1.5 touch:min-w-11"}
          >
            <ChevronDown className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-auto min-w-[200px]"
            // "Retry with edits" moves focus to its own text box, so don't pull it back here.
            finalFocus={() => !openingEditRef.current}
          >
            {alternateProviders.length > 0 && (
              <DropdownMenuGroup>
                <DropdownMenuLabel>Retry with…</DropdownMenuLabel>
                {alternateProviders.map((p) => (
                  <DropdownMenuItem key={p.id} onClick={() => void retry(p.id)}>
                    <RotateCcw className="size-3.5 text-muted-foreground" />
                    <span className="truncate">{p.name}</span>
                    {p.isDefault && (
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground">default</span>
                    )}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            )}
            {alternateProviders.length > 0 && description !== undefined && <DropdownMenuSeparator />}
            {description !== undefined && (
              <DropdownMenuItem
                onClick={() => {
                  openingEditRef.current = true;
                  setEditAlign("left");
                  setEditMode(true);
                }}
              >
                <PencilLine className="size-3.5 text-muted-foreground" />
                Retry with edits…
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {/* Inline edit panel — shown below the button row when editMode is true */}
      {editMode && (
        <div
          ref={panelRef}
          className={`absolute top-[calc(100%+4px)] mt-1 z-50 bg-popover border border-border rounded-lg shadow-lg p-4 w-[min(420px,calc(100vw-1.5rem))] flex flex-col gap-3 max-sm:fixed max-sm:inset-x-3 max-sm:top-[calc(env(safe-area-inset-top)+4rem)] max-sm:mt-0 max-sm:w-auto max-sm:max-h-[calc(100dvh-6rem)] max-sm:overflow-y-auto ${
            editAlign === "left" ? "sm:left-0" : "sm:right-0"
          }`}
        >
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
            Edit prompt, then retry
          </p>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Description</label>
            <Textarea
              value={editedDescription}
              onChange={(e) => setEditedDescription(e.target.value)}
              rows={5}
              className="text-sm resize-none"
              placeholder="What should the agent do?"
              autoFocus
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Context (optional)</label>
            <Textarea
              value={editedContext}
              onChange={(e) => setEditedContext(e.target.value)}
              rows={3}
              className="text-sm resize-none"
              placeholder="Additional context, constraints, notes…"
            />
          </div>
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              className="px-2 text-xs text-muted-foreground hover:text-foreground touch:min-h-11 touch:px-3"
              onClick={() => setEditMode(false)}
            >
              Cancel
            </button>
            <Button
              size="sm"
              disabled={loading || !editedDescription.trim()}
              onClick={() => void retryWithEdits()}
            >
              <RotateCcw className="size-3.5 mr-1.5" />
              {loading ? "Retrying…" : "Retry with edits"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
