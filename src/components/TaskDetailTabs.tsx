"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type React from "react";
import { AlertCircle } from "lucide-react";
import { useActiveTabInView } from "@/hooks/useActiveTabInView";
import { TEAM_MEMBER_FILTER_EVENT, type TeamMemberFilterDetail } from "@/components/TeamProgressTracker";
import { TASK_LOG_ERRORS_EVENT, type TaskLogErrorsDetail } from "@/components/LogViewer";

export interface TaskDetailTab {
  /** Stable id, also used as the URL hash (`/tasks/<id>#activity`). */
  id: string;
  label: string;
  icon?: React.ReactNode;
  /** Small count shown after the label (e.g. number of instances). */
  count?: number;
  /** Draws attention to a tab that needs the user (a pending decision). */
  attention?: boolean;
  /**
   * Errors this tab holds (the activity log's error lines). Above zero, the tab gets a
   * red count so a failure isn't missed while another tab is open. The Activity tab's
   * count is kept live by LogViewer (TASK_LOG_ERRORS_EVENT).
   */
  errorCount?: number;
  content: React.ReactNode;
}

/**
 * The task page's main column: one card with a tab strip instead of a stack of
 * collapsible cards. Every panel stays mounted (inactive ones are just hidden) so
 * the live log stream, terminal history and polling trackers survive tab switches.
 * The selected tab is mirrored in the URL hash so a refresh or shared link keeps it.
 */
export function TaskDetailTabs({
  taskId,
  tabs,
  defaultTab,
}: {
  taskId: string;
  tabs: TaskDetailTab[];
  defaultTab: string;
}) {
  const ids = tabs.map((t) => t.id);
  const idsKey = ids.join(",");
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  // The tab the user picked on this page view; null = follow the URL hash / default.
  const [chosen, setChosen] = useState<string | null>(null);

  // The URL hash names a tab after a refresh, a shared link or back/forward navigation.
  // A real hashchange (not our own replaceState) hands control back to the hash.
  const subscribeHash = useCallback((onChange: () => void) => {
    const handler = () => { setChosen(null); onChange(); };
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }, [setChosen]);
  const hash = useSyncExternalStore(
    subscribeHash,
    () => decodeURIComponent(window.location.hash.slice(1)),
    () => "",
  );

  const active =
    chosen && ids.includes(chosen) ? chosen
    : ids.includes(hash) ? hash
    : ids.includes(defaultTab) ? defaultTab
    : ids[0];

  const stripRef = useActiveTabInView<HTMLDivElement>(active);

  const select = useCallback((id: string, opts?: { focus?: boolean }) => {
    setChosen(id);
    const url = new URL(window.location.href);
    url.hash = id;
    window.history.replaceState(window.history.state, "", url);
    if (opts?.focus) tabRefs.current.get(id)?.focus();
  }, [setChosen]);

  // Live error count for the Activity tab, reported by its LogViewer as lines stream in;
  // null until it reports, so the server-rendered count shows first.
  const [liveActivityErrors, setLiveActivityErrors] = useState<number | null>(null);
  useEffect(() => {
    const onErrors = (e: Event) => {
      const detail = (e as CustomEvent<TaskLogErrorsDetail>).detail;
      if (detail?.taskId === taskId) setLiveActivityErrors(detail.count);
    };
    window.addEventListener(TASK_LOG_ERRORS_EVENT, onErrors);
    return () => window.removeEventListener(TASK_LOG_ERRORS_EVENT, onErrors);
  }, [taskId]);

  // Bring the relevant tab forward when another part of the page acts on it:
  // "Verify completion" in the Actions menu renders into the Result tab, and
  // clicking a member in the team tracker filters the activity log.
  useEffect(() => {
    const has = (id: string) => idsKey.split(",").includes(id);
    const onVerify = () => { if (has("result")) select("result"); };
    const onMemberFilter = (e: Event) => {
      const detail = (e as CustomEvent<TeamMemberFilterDetail>).detail;
      if (detail?.taskId === taskId && detail.member && has("activity")) select("activity");
    };
    const verifyEvent = `verify-completion-${taskId}`;
    window.addEventListener(verifyEvent, onVerify);
    window.addEventListener(TEAM_MEMBER_FILTER_EVENT, onMemberFilter);
    return () => {
      window.removeEventListener(verifyEvent, onVerify);
      window.removeEventListener(TEAM_MEMBER_FILTER_EVENT, onMemberFilter);
    };
  }, [idsKey, taskId, select]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = ids.indexOf(active);
    let next: string | undefined;
    if (e.key === "ArrowRight") next = ids[(i + 1) % ids.length];
    else if (e.key === "ArrowLeft") next = ids[(i - 1 + ids.length) % ids.length];
    else if (e.key === "Home") next = ids[0];
    else if (e.key === "End") next = ids[ids.length - 1];
    if (next) {
      e.preventDefault();
      select(next, { focus: true });
    }
  };

  return (
    <div className="rounded-xl border border-border bg-card text-card-foreground shadow-sm min-w-0">
      <div
        ref={stripRef}
        role="tablist"
        aria-label="Task sections"
        onKeyDown={onKeyDown}
        className="flex items-center gap-1 overflow-x-auto border-b border-border px-2 sm:px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((t) => {
          const isActive = t.id === active;
          const errorCount = t.id === "activity" && liveActivityErrors !== null
            ? liveActivityErrors
            : t.errorCount ?? 0;
          const hasErrors = errorCount > 0;
          return (
            <button
              key={t.id}
              ref={(el) => {
                if (el) tabRefs.current.set(t.id, el);
                else tabRefs.current.delete(t.id);
              }}
              type="button"
              role="tab"
              id={`task-tab-${t.id}`}
              aria-selected={isActive}
              aria-controls={`task-panel-${t.id}`}
              tabIndex={isActive ? 0 : -1}
              onClick={() => select(t.id)}
              className={`relative -mb-px flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-t-md ${
                isActive
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.icon && <span className="shrink-0 [&_svg]:size-4">{t.icon}</span>}
              {t.label}
              {t.count !== undefined && (
                <span className="rounded-full bg-muted px-1.5 py-px text-[11px] tabular-nums text-muted-foreground">
                  {t.count}
                </span>
              )}
              {hasErrors && (
                <span
                  className="flex items-center gap-0.5 rounded-full bg-red-500/15 px-1.5 py-px text-[11px] font-semibold tabular-nums text-red-600 dark:text-red-400"
                  title={`${errorCount} error${errorCount === 1 ? "" : "s"} in the log`}
                  aria-label={`${errorCount} error${errorCount === 1 ? "" : "s"}`}
                >
                  <AlertCircle className="size-3" aria-hidden />
                  {errorCount}
                </span>
              )}
              {t.attention && (
                <span className="relative flex size-2" aria-label="needs attention">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-amber-400 opacity-60" />
                  <span className="relative inline-flex size-2 rounded-full bg-amber-400" />
                </span>
              )}
            </button>
          );
        })}
      </div>
      {tabs.map((t) => (
        <div
          key={t.id}
          role="tabpanel"
          id={`task-panel-${t.id}`}
          aria-labelledby={`task-tab-${t.id}`}
          hidden={t.id !== active}
          className="p-4 sm:p-5 min-w-0"
        >
          {t.content}
        </div>
      ))}
    </div>
  );
}
