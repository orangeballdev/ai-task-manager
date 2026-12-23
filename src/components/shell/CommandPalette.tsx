"use client";
// ⌘K / Ctrl-K command palette: jump to pages, recent tasks (and a live task search), and
// actions. Opened from the rail's Search icon or the shortcut; Esc or a click outside
// closes it (on touch screens the "esc" hint is a close button). On /docs pages ⌘K stays with the docs search (it calls preventDefault first).
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Search, X } from "lucide-react";
import { filterPalette, moveSelection, type PaletteItem } from "@/lib/shell";
import { ShellIconView } from "./icons";

interface TaskHit {
  id: string;
  title: string;
  workload?: string | null;
  repos?: { alias: string }[];
}

export function CommandPalette({ open, onClose, items }: { open: boolean; onClose: () => void; items: PaletteItem[] }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [hits, setHits] = useState<{ q: string; tasks: TaskHit[] } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    restoreFocus.current = document.activeElement as HTMLElement | null;
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      clearTimeout(t);
      restoreFocus.current?.focus?.();
    };
  }, [open]);

  // Live task search once something is typed (the same endpoint the old nav search used).
  const q = query.trim();
  useEffect(() => {
    if (!open || q.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/tasks?q=${encodeURIComponent(q)}`);
        if (!res.ok) return;
        const data = (await res.json()) as TaskHit[];
        if (!cancelled) setHits({ q, tasks: data.slice(0, 6) });
      } catch {
        // keep the static results
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, open]);

  const results = useMemo(() => {
    const base = filterPalette(items, q);
    if (q.length < 2 || hits?.q !== q) return base;
    const seen = new Set(base.map((b) => b.href));
    const extra: PaletteItem[] = hits.tasks
      .map((t) => ({
        id: `task:${t.id}`,
        group: "Tasks" as const,
        label: t.title,
        href: `/tasks/${t.id}`,
        hint: t.repos?.[0]?.alias ?? t.workload ?? undefined,
        icon: `workload:${t.workload || "coding"}` as const,
      }))
      .filter((t) => !seen.has(t.href));
    return [...base, ...extra];
  }, [items, q, hits]);

  const sel = Math.min(selected, results.length - 1);

  function go(item: PaletteItem | undefined) {
    if (!item) return;
    onClose();
    setQuery("");
    if (/^https?:\/\//.test(item.href)) window.open(item.href, "_blank", "noopener,noreferrer");
    else router.push(item.href);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = moveSelection(sel, e.key === "ArrowDown" ? 1 : -1, results.length);
      setSelected(next);
      listRef.current?.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      go(results[sel]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "Tab") {
      // Keep focus in the dialog: the input is the only tab stop; arrows move the selection.
      e.preventDefault();
    }
  }

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-start justify-center bg-[rgba(20,20,24,.28)] px-4 pt-[12vh] touch:px-3 touch:pt-[max(0.75rem,env(safe-area-inset-top))]"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div role="dialog" aria-modal="true" aria-label="Search and jump to" className="w-[620px] max-w-full overflow-hidden rounded-2xl border border-line bg-background shadow-[0_24px_70px_rgba(0,0,0,.22)]">
        <div className="flex items-center gap-2.5 border-b border-line px-[18px] py-4">
          <Search className="size-[18px] text-muted-foreground" aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => { setQuery(e.target.value); setSelected(0); }}
            onKeyDown={onKeyDown}
            placeholder="Search tasks, pages and actions…"
            aria-label="Search tasks, pages and actions"
            role="combobox"
            aria-expanded="true"
            aria-controls="shell-palette-list"
            aria-activedescendant={sel >= 0 && results[sel] ? `palette-${results[sel].id}` : undefined}
            className="min-w-0 flex-1 bg-transparent text-[17px] text-foreground outline-none placeholder:text-faint"
          />
          <kbd className="rounded-[5px] border border-b-2 border-line2 px-1.5 text-[11.5px] text-muted-foreground touch:hidden">esc</kbd>
          <button
            type="button"
            tabIndex={-1}
            onClick={onClose}
            aria-label="Close search"
            className="-my-3 -mr-3 hidden size-11 shrink-0 place-items-center rounded-lg text-muted-foreground touch:grid"
          >
            <X className="size-5" aria-hidden="true" />
          </button>
        </div>
        <div ref={listRef} id="shell-palette-list" role="listbox" aria-label="Results" className="max-h-[min(60vh,480px)] overflow-y-auto overscroll-contain p-2 touch:max-h-[min(55dvh,480px)]">
          {results.length === 0 && <p className="px-2.5 py-6 text-center text-sm text-muted-foreground">Nothing matches “{q}”.</p>}
          {results.map((it, i) => {
            const header = i === 0 || results[i - 1].group !== it.group ? it.group : null;
            return (
              <div key={it.id}>
                {header && <div className="px-2.5 pb-1 pt-2 text-xs font-semibold uppercase tracking-[.05em] text-faint" role="presentation">{header}</div>}
                <div
                  id={`palette-${it.id}`}
                  role="option"
                  aria-selected={i === sel}
                  data-index={i}
                  onMouseMove={() => setSelected(i)}
                  onClick={() => go(it)}
                  className={`flex cursor-pointer items-center gap-[11px] rounded-[9px] px-2.5 py-[9px] text-[14.5px] touch:min-h-11 ${i === sel ? "bg-pill" : ""}`}
                >
                  <ShellIconView name={it.icon} className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{it.label}</span>
                  {it.hint && <span className="ml-auto max-w-[40%] shrink-0 truncate text-[12.5px] text-faint">{it.hint}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
