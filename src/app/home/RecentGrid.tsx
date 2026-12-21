"use client";
// Home's Recent section: a 3-column grid (or a list) of the latest tasks with a real preview
// of their output where there is one, "Edited X ago", search, a grid/list toggle, "See all"
// and pins (stored per user on the server, so they follow you across devices; same service as the
// MCP pin_item / unpin_item tools — src/lib/recent-store.ts). Previews are chosen server-side (src/lib/home-recent.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { LayoutGrid, List, Pin, Play, Search, X } from "lucide-react";
import type { HomeRecentCard } from "@/lib/home-recent-store";
import { HOME_PINS_KEY, orderByPins, parsePins, togglePin, type RecentPreview } from "@/lib/home-recent";
import { timeAgo } from "@/lib/shell";
import { WorkloadIcon } from "@/components/shell/icons";
import { StatusWord } from "@/components/shell/StatusWord";

const VIEW_KEY = "ctm-home-recent-view";

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStorage(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore
  }
}
function removeStorage(key: string) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function Badge({ children, corner = "tl" }: { children: React.ReactNode; corner?: "tl" | "br" }) {
  return (
    <span className={`absolute flex items-center gap-[5px] rounded-[7px] bg-background/90 px-[7px] py-[3px] text-[11.5px] font-semibold text-foreground backdrop-blur-sm ${corner === "tl" ? "left-2.5 top-2.5" : "bottom-2.5 right-2.5"}`}>
      {children}
    </span>
  );
}

export function PreviewThumb({ preview, workload }: { preview: RecentPreview; workload: string }) {
  switch (preview.kind) {
    case "html":
      return (
        <div className="absolute inset-0 overflow-hidden bg-white">
          {/* A scaled-down, inert render of the page: no scripts, no pointer events. */}
          <iframe
            src={preview.url}
            title=""
            aria-hidden="true"
            tabIndex={-1}
            sandbox=""
            loading="lazy"
            className="pointer-events-none absolute left-0 top-0 h-[400%] w-[400%] origin-top-left scale-25 border-0"
          />
          <Badge><WorkloadIcon workload={workload} className="size-3" />{preview.label}</Badge>
        </div>
      );
    case "image":
      return (
        <>
          {/* eslint-disable-next-line @next/next/no-img-element -- task output served by /api/files */}
          <img src={preview.url} alt="" loading="lazy" className="absolute inset-0 size-full object-cover" />
          {preview.play && (
            <>
              <div className="absolute inset-0 bg-[linear-gradient(180deg,transparent_50%,rgba(0,0,0,.45))]" />
              <div className="absolute inset-0 grid place-items-center">
                <span className="grid size-[46px] place-items-center rounded-full bg-white/90 text-[#222]"><Play className="size-5 fill-current" aria-hidden="true" /></span>
              </div>
            </>
          )}
          <Badge><WorkloadIcon workload={workload} className="size-3" />{preview.label}</Badge>
        </>
      );
    case "video":
      return (
        <>
          <video src={preview.url} preload="metadata" muted playsInline aria-hidden="true" className="absolute inset-0 size-full bg-black object-cover" />
          <div className="absolute inset-0 grid place-items-center">
            <span className="grid size-[46px] place-items-center rounded-full bg-white/90 text-[#222]"><Play className="size-5 fill-current" aria-hidden="true" /></span>
          </div>
          <Badge><WorkloadIcon workload={workload} className="size-3" />{preview.label}</Badge>
        </>
      );
    case "markdown":
      return (
        <div className="absolute inset-0 overflow-hidden bg-card px-[9%] py-[7%] text-[11px] leading-normal text-[var(--duet-text2)]">
          {preview.heading && <div className="mb-1.5 text-[13px] font-bold leading-tight text-foreground">{preview.heading}</div>}
          <div className="line-clamp-6">{preview.text}</div>
          <Badge corner="br"><WorkloadIcon workload={workload} className="size-3" />{preview.label}</Badge>
        </div>
      );
    case "pr":
      return (
        <div className="absolute inset-0 overflow-hidden bg-card px-[8%] py-[7%] text-[11px] text-[var(--duet-text2)]">
          <div className="mb-2 flex items-center gap-1.5">
            <span className="rounded-full bg-status-review-bg px-2 py-0.5 text-[10px] font-[650] text-status-review">{preview.label}</span>
            {preview.repo && (
              <span className="truncate font-mono text-[10px] text-muted-foreground">{preview.repo}{preview.target ? ` → ${preview.target}` : ""}</span>
            )}
          </div>
          <div className="mb-2 line-clamp-2 text-[13px] font-[650] leading-tight text-foreground">{preview.title}</div>
          {preview.diff ? (
            <>
              <div className="mb-2 flex gap-2.5 font-[650]">
                <span className="text-status-ok">+{preview.diff.added}</span>
                <span className="text-status-bad">−{preview.diff.removed}</span>
                <span className="font-medium text-muted-foreground">{preview.diff.files} file{preview.diff.files === 1 ? "" : "s"}</span>
              </div>
              <div className="font-mono text-[9.5px] leading-[1.7] text-muted-foreground">
                {preview.diff.paths.map((p) => <div key={p} className="truncate">{p}</div>)}
              </div>
            </>
          ) : (
            <div className="text-muted-foreground">Open the task for the diff.</div>
          )}
        </div>
      );
    case "placeholder":
      return (
        <div className="absolute inset-0 grid place-items-center bg-peach text-peach-ink">
          <span className="grid size-16 place-items-center rounded-[18px] bg-background/55">
            <WorkloadIcon workload={preview.workload} className="size-7" />
          </span>
        </div>
      );
  }
}

export function RecentGrid({ cards, seeAllHref }: { cards: HomeRecentCard[]; seeAllHref: string }) {
  const [view, setView] = useState<"grid" | "list">("grid");
  const router = useRouter();
  // Pinned ids, newest pin first. The server sends cards pinned-first in that order.
  const serverPins = useMemo(() => cards.filter((c) => c.pinned).map((c) => c.id), [cards]);
  const [pins, setPins] = useState<string[]>(serverPins);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // localStorage is client-only, so the saved view is applied after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (readStorage(VIEW_KEY) === "list") setView("list");
    // One-time migration: pins this browser kept before they moved server-side.
    const raw = readStorage(HOME_PINS_KEY);
    if (raw !== null) {
      const legacy = parsePins(raw);
      if (legacy.length === 0) {
        removeStorage(HOME_PINS_KEY);
        return;
      }
      fetch("/api/recent/pins/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ taskIds: legacy }) })
        .then((res) => {
          if (!res.ok) return;
          removeStorage(HOME_PINS_KEY);
          router.refresh();
        })
        .catch(() => {});
    }
  }, [router]);

  // A refresh (another device, MCP, the import above) brings new server pins.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPins(serverPins);
  }, [serverPins]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q ? cards.filter((c) => c.title.toLowerCase().includes(q)) : cards;
    return orderByPins(filtered, pins);
  }, [cards, pins, query]);

  function choose(v: "grid" | "list") {
    setView(v);
    writeStorage(VIEW_KEY, v);
  }
  function pin(id: string) {
    const wasPinned = pins.includes(id);
    setPins((p) => togglePin(p, id));
    fetch(`/api/recent/${encodeURIComponent(id)}/pin`, { method: wasPinned ? "DELETE" : "POST" })
      .then((res) => {
        if (!res.ok) throw new Error(String(res.status));
      })
      .catch(() => {
        // Put it back as it was if the server didn't take it.
        setPins((p) => (p.includes(id) === wasPinned ? p : togglePin(p, id)));
      });
  }

  const now = new Date();
  const iconBtn = "grid size-[30px] place-items-center rounded-lg text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <section className="mt-16" aria-labelledby="home-recent-title">
      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        <h2 id="home-recent-title" className="mr-auto text-[19px] font-semibold tracking-[-0.01em]">Recent</h2>
        {searchOpen ? (
          <span className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); setSearchOpen(false); } }}
              placeholder="Search recent…"
              aria-label="Search recent tasks"
              className="h-[30px] w-48 rounded-lg border border-line2 bg-background pl-8 pr-7 text-sm outline-none focus-visible:border-focus-soft"
              autoFocus
            />
            <button type="button" onClick={() => { setQuery(""); setSearchOpen(false); }} aria-label="Close search" className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </span>
        ) : (
          <button type="button" className={iconBtn} onClick={() => setSearchOpen(true)} aria-label="Search recent" title="Search recent">
            <Search className="size-4" aria-hidden="true" />
          </button>
        )}
        <span className="inline-flex rounded-[9px] border border-line2 p-0.5" role="group" aria-label="View">
          <button type="button" onClick={() => choose("grid")} aria-pressed={view === "grid"} aria-label="Grid view" title="Grid" className={`grid h-[26px] w-[30px] place-items-center rounded-[7px] outline-none focus-visible:ring-2 focus-visible:ring-ring ${view === "grid" ? "bg-pill text-foreground" : "text-muted-foreground"}`}>
            <LayoutGrid className="size-3.5" aria-hidden="true" />
          </button>
          <button type="button" onClick={() => choose("list")} aria-pressed={view === "list"} aria-label="List view" title="List" className={`grid h-[26px] w-[30px] place-items-center rounded-[7px] outline-none focus-visible:ring-2 focus-visible:ring-ring ${view === "list" ? "bg-pill text-foreground" : "text-muted-foreground"}`}>
            <List className="size-3.5" aria-hidden="true" />
          </button>
        </span>
        <Link href={seeAllHref} className="inline-flex h-[30px] items-center rounded-[10px] px-[11px] text-[13px] font-[550] text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          See all
        </Link>
      </div>

      {cards.length === 0 ? (
        <p className="rounded-card border border-dashed border-line2 px-6 py-10 text-center text-sm text-muted-foreground">
          Nothing here yet. Describe a task above and it shows up here.
        </p>
      ) : shown.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">No recent tasks match “{query}”.</p>
      ) : (
        <ul className={view === "grid" ? "grid grid-cols-1 gap-[22px] md:grid-cols-2 xl:grid-cols-3" : "flex flex-col"} data-view={view}>
          {shown.map((c) => {
            const pinned = pins.includes(c.id);
            return (
              <li key={c.id} className={view === "list" ? "group flex items-center gap-3.5 rounded-xl p-2 hover:bg-hover" : "group"}>
                <Link
                  href={`/tasks/${c.id}`}
                  className={`relative block shrink-0 overflow-hidden rounded-card border border-line bg-cream outline-none transition-shadow group-hover:border-line2 group-hover:shadow-[0_8px_24px_-12px_rgba(0,0,0,.18)] focus-visible:ring-2 focus-visible:ring-ring ${view === "list" ? "aspect-[16/10] w-24" : "aspect-[16/10]"}`}
                  aria-label={c.title}
                  tabIndex={view === "list" ? -1 : undefined}
                >
                  <PreviewThumb preview={c.preview} workload={c.workload} />
                </Link>
                <div className={`flex min-w-0 items-start gap-2 ${view === "list" ? "flex-1" : "px-0.5 pt-3"}`}>
                  <div className="min-w-0 flex-1">
                    <Link href={`/tasks/${c.id}`} className="block truncate rounded text-[15px] font-[550] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring" title={c.title}>
                      {c.title}
                    </Link>
                    <span className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
                      <span>Edited {timeAgo(c.updatedAt, now)}</span>
                      {(c.needsYou || c.tone === "running") && (
                        <>
                          <span aria-hidden="true">·</span>
                          <StatusWord label={c.statusLabel} tone={c.tone} />
                        </>
                      )}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => pin(c.id)}
                    aria-pressed={pinned}
                    aria-label={pinned ? `Unpin ${c.title}` : `Pin ${c.title}`}
                    title={pinned ? "Unpin" : "Pin"}
                    className={`grid size-7 shrink-0 place-items-center rounded-lg outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring ${pinned ? "text-brand" : "text-faint hover:text-foreground"}`}
                  >
                    <Pin className={`size-4 ${pinned ? "fill-current" : ""}`} aria-hidden="true" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
