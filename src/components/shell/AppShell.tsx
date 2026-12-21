"use client";
// The Calm Duet app shell: dark icon rail + light sidebar + main area with a page header.
// The shell fills exactly the viewport; only the content column scrolls (shellFrame()).
// Collapsing (icon rail only) is remembered in localStorage and applied before paint via
// <html data-sidebar> (SIDEBAR_BOOT_SCRIPT in the root layout). Below 900px the rail and
// the sidebar become one drawer opened from the page header; Esc, the scrim or following
// a link closes it. ⌘K / Ctrl-K opens the command palette. Layout rules: src/lib/shell.ts.
import { Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  activeNavKey,
  buildPaletteItems,
  CHAT_RUNNING_REFRESH_MS,
  finishedChats,
  pageMetaFor,
  readSidebarCollapsed,
  shellFrame,
  shellReducer,
  SHELL_REFRESH_EVENT,
  writeSidebarCollapsed,
  type ShellData,
} from "@/lib/shell";
import { toast } from "sonner";
import { IconRail } from "./IconRail";
import { Sidebar, type ShellUser } from "./Sidebar";
import { PageHeader } from "./PageHeader";
import { CommandPalette } from "./CommandPalette";
import { AboutDialog } from "@/components/AboutModal";
import { useProviderHealth } from "@/components/provider-health/useProviderHealth";
import type { BuildInfo } from "@/lib/build-info";

/** How often the sidebar refreshes Recent / the Inbox badge / spend while the tab is visible. */
const REFRESH_MS = 30_000;

function safeLocalStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Reads ?workload= (the rail's workload icons) in its own Suspense boundary. */
function WorkloadParam({ onChange }: { onChange: (w: string | null) => void }) {
  const params = useSearchParams();
  const workload = params.get("workload");
  useEffect(() => onChange(workload), [workload, onChange]);
  return null;
}

export interface AppShellProps {
  initialData: ShellData;
  /** The signed-in user (null without a session, or while sign-in is off). */
  user: ShellUser | null;
  /**
   * "Require sign-in" (authRequired(), Settings → Security). Off: no Sign in, Sign out or
   * account items anywhere in the shell.
   */
  authEnabled: boolean;
  /** For the Help dialog (version, build time). */
  buildInfo: BuildInfo;
  taskBoardEnabled: boolean;
  pendingProposals: number;
  pendingSuggestions: number;
  docsUrl: string;
  /** Shown above the page (e.g. the "change your initial password" banner). */
  banner?: React.ReactNode;
  /** Below the page (copyright footer). */
  footer?: React.ReactNode;
  children: React.ReactNode;
}

export function AppShell({ initialData, user, authEnabled, buildInfo, taskBoardEnabled, pendingProposals, pendingSuggestions, docsUrl, banner, footer, children }: AppShellProps) {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const [workload, setWorkload] = useState<string | null>(null);
  const [state, dispatch] = useReducer(shellReducer, { collapsed: false, drawerOpen: false });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const openHelp = useCallback(() => setHelpOpen(true), []);
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  // Mounted once here: drives the You menu's Provider health item and its warning dot, and
  // keeps the periodic health checks running.
  const health = useProviderHealth();
  const [data, setData] = useState<ShellData>(initialData);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const hydrated = useRef(false);

  // Restore the remembered collapsed state (the boot script already applied it to <html>).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage is client-only
    if (readSidebarCollapsed(safeLocalStorage())) dispatch({ type: "set-collapsed", collapsed: true });
  }, []);

  // Mirror collapsed onto <html data-sidebar> (CSS hides the sidebar) and remember it.
  useEffect(() => {
    if (!hydrated.current) {
      // First run: nothing changed yet (the restore above re-runs this with the stored value).
      hydrated.current = true;
      return;
    }
    const root = document.documentElement;
    if (state.collapsed) root.dataset.sidebar = "collapsed";
    else delete root.dataset.sidebar;
    writeSidebarCollapsed(safeLocalStorage(), state.collapsed);
  }, [state.collapsed]);

  // Following a link closes the drawer.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a no-op unless the drawer is open
    dispatch({ type: "navigate" });
  }, [pathname]);

  // The page scrolls inside the content column (not the window), so a new page starts at the
  // top — unless the URL points at an anchor.
  useEffect(() => {
    if (scrollRef.current && !window.location.hash) scrollRef.current.scrollTop = 0;
  }, [pathname]);

  // Growing past the breakpoint closes the drawer.
  useEffect(() => {
    const onResize = () => dispatch({ type: "resize", width: window.innerWidth });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Drawer focus: into the drawer when it opens, back to the menu button when it closes.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (state.drawerOpen) {
      drawerRef.current?.querySelector<HTMLElement>("a, button")?.focus();
    } else if (wasOpen.current) {
      menuButtonRef.current?.focus();
    }
    wasOpen.current = state.drawerOpen;
  }, [state.drawerOpen]);

  // ⌘K / Ctrl-K toggles the palette (unless a page — the docs — already handled it); Esc closes the drawer.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        if (e.defaultPrevented) return;
        e.preventDefault();
        setPaletteOpen((o) => !o);
        return;
      }
      if (e.key === "Escape") dispatch({ type: "escape" });
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Keep Recent / the Inbox badge / spend fresh.
  const refresh = useCallback(async () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    try {
      const res = await fetch("/api/shell", { cache: "no-store" });
      if (res.ok) setData((await res.json()) as ShellData);
    } catch {
      // keep the last copy
    }
  }, []);
  useEffect(() => {
    const t = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    // A page that just changed what the sidebar shows (an Inbox decision) asks for a refresh now.
    window.addEventListener(SHELL_REFRESH_EVENT, refresh);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener(SHELL_REFRESH_EVENT, refresh);
    };
  }, [refresh]);
  // A chat reply runs on the server while the user is elsewhere: refresh more often while
  // one does, and say when it has finished (the open conversation says so itself).
  const chatRunningCount = data.chatRunning?.length ?? 0;
  useEffect(() => {
    if (!chatRunningCount) return;
    const t = setInterval(refresh, CHAT_RUNNING_REFRESH_MS);
    return () => clearInterval(t);
  }, [chatRunningCount, refresh]);
  const lastRunning = useRef(initialData.chatRunning);
  useEffect(() => {
    const before = lastRunning.current;
    lastRunning.current = data.chatRunning;
    const open = window.location.pathname === "/chat" ? new URLSearchParams(window.location.search).get("c") : null;
    for (const c of finishedChats(before, data.chatRunning, open)) {
      const href = `/chat?c=${encodeURIComponent(c.id)}`;
      toast.success(`The assistant finished replying in “${c.title}”.`, { action: { label: "Open", onClick: () => router.push(href) } });
    }
  }, [data.chatRunning, router]);
  const firstPath = useRef(pathname);
  useEffect(() => {
    if (pathname !== firstPath.current) void refresh();
  }, [pathname, refresh]);

  const active = activeNavKey(pathname, workload);
  const meta = pageMetaFor(pathname);
  const activeTaskId = /^\/tasks\/(?!new$|kanban$)([^/]+)/.exec(pathname)?.[1] ?? null;
  const paletteItems = useMemo(
    () => buildPaletteItems({ needsYouCount: data.needsYouCount, recent: data.recent, workloads: data.workloads, taskBoardEnabled, pendingProposals, pendingSuggestions, docsUrl }),
    [data, taskBoardEnabled, pendingProposals, pendingSuggestions, docsUrl],
  );
  const closeDrawer = () => dispatch({ type: "close-drawer" });
  // Help opens a dialog over the page: close the drawer first so the page isn't inert behind it.
  const onHelp = () => { closeDrawer(); openHelp(); };
  const you = { authEnabled, user: authEnabled ? user : null, health, docsUrl, onHelp, onNavigate: closeDrawer };
  const frame = shellFrame(pathname);

  return (
    <div className={frame.shell} data-drawer={state.drawerOpen ? "open" : "closed"} data-testid="app-shell">
      <Suspense fallback={null}>
        <WorkloadParam onChange={setWorkload} />
      </Suspense>
      <div id="shell-drawer" ref={drawerRef} className="contents">
        <IconRail
          active={active}
          workloads={data.workloads}
          collapsed={state.collapsed}
          drawerOpen={state.drawerOpen}
          onToggleSidebar={() => dispatch({ type: "toggle-sidebar", width: window.innerWidth })}
          onSearch={() => setPaletteOpen(true)}
          onNavigate={closeDrawer}
          chatApprovals={data.chatApprovals}
          taskBoardEnabled={taskBoardEnabled}
          you={you}
        />
        <Sidebar
          data={data}
          active={active}
          activeTaskId={activeTaskId}
          user={you.user}
          authEnabled={authEnabled}
          health={health}
          onHelp={onHelp}
          taskBoardEnabled={taskBoardEnabled}
          pendingProposals={pendingProposals}
          pendingSuggestions={pendingSuggestions}
          docsUrl={docsUrl}
          onNavigate={closeDrawer}
        />
      </div>
      <div className="shell-scrim" onClick={closeDrawer} aria-hidden="true" data-testid="drawer-scrim" />
      {/* While the drawer is open the page behind it is inert, so Tab stays in the drawer. */}
      <div ref={scrollRef} className={frame.column} data-testid="shell-scroll" inert={state.drawerOpen || undefined}>
        <PageHeader
          title={meta.title}
          icon={meta.icon}
          drawerOpen={state.drawerOpen}
          onMenu={() => dispatch({ type: "toggle-drawer" })}
          menuButtonRef={menuButtonRef}
        />
        {banner}
        <main id="main" className={frame.main}>{children}</main>
        {footer}
      </div>
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} items={paletteItems} />
      <AboutDialog buildInfo={buildInfo} open={helpOpen} onClose={closeHelp} />
    </div>
  );
}
