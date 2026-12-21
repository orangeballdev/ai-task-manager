"use client";
// The dark ~52px icon rail: sidebar toggle, Home, Search (command palette), Task board,
// one icon per enabled workload (the Tasks board filtered to it), Files, Skills,
// Repositories, Connectors & Vault, Settings, "+" (new task) and — while the sidebar is
// collapsed, so its footer is hidden — the "You" menu. Every item is icon-only, so each has an
// aria-label and a tooltip (hover and keyboard focus).
import Link from "next/link";
import { PanelLeft, Plus, Search } from "lucide-react";
import type { ShellIcon, ShellWorkload } from "@/lib/shell";
import { chatApprovalsBadge, type ChatApprovalsSummary } from "@/lib/assistant-approvals";
import { ShellIconView, WorkloadIcon } from "./icons";
import { YouMenu, type YouMenuProps } from "./YouMenu";

const ITEM =
  "rail-tip grid size-9 place-items-center rounded-[10px] outline-none transition-colors hover:bg-rail-hover hover:text-white focus-visible:ring-2 focus-visible:ring-focus-soft";

function railClass(on: boolean, extra = "") {
  return `${ITEM} ${on ? "bg-rail-on text-white" : "text-rail-fg"} ${extra}`;
}

function RailLink({ href, label, icon, on, onNavigate, kbd }: { href: string; label: string; icon: ShellIcon; on: boolean; onNavigate?: () => void; kbd?: string }) {
  return (
    <Link href={href} aria-label={label} data-tip={kbd ? `${label}  ${kbd}` : label} aria-current={on ? "page" : undefined} className={railClass(on)} onClick={onNavigate}>
      <ShellIconView name={icon} className="size-[19px]" />
    </Link>
  );
}

function Sep() {
  return <div className="my-[7px] h-px w-[22px] bg-rail-sep" aria-hidden="true" />;
}

export interface IconRailProps {
  active: string | null;
  workloads: ShellWorkload[];
  collapsed: boolean;
  drawerOpen: boolean;
  onToggleSidebar: () => void;
  onSearch: () => void;
  onNavigate?: () => void;
  /** Pending assistant-chat approvals: with the sidebar collapsed, the rail shows them. */
  chatApprovals?: ChatApprovalsSummary;
  /** The Task board when it's on (default), else the task list. */
  taskBoardEnabled?: boolean;
  /** The "You" menu, shown at the foot of the rail while the sidebar is collapsed. */
  you?: Omit<YouMenuProps, "variant">;
}

export function IconRail({ active, workloads, collapsed, drawerOpen, onToggleSidebar, onSearch, onNavigate, chatApprovals, taskBoardEnabled = true, you }: IconRailProps) {
  const toggleLabel = drawerOpen ? "Close menu" : collapsed ? "Expand sidebar" : "Collapse sidebar";
  // The sidebar's Assistant entry carries the badge; collapsed, the rail shows it instead.
  const sidebarHidden = collapsed && !drawerOpen;
  const chatBadge = sidebarHidden ? chatApprovalsBadge(chatApprovals, active) : null;
  return (
    <nav
      aria-label="Workspace"
      data-testid="icon-rail"
      className="shell-rail z-30 flex w-[var(--duet-rail-w)] shrink-0 flex-col items-center gap-0.5 bg-rail py-2.5 text-rail-fg"
      style={{ paddingTop: "max(10px, env(safe-area-inset-top))" }}
    >
      <button type="button" onClick={onToggleSidebar} aria-label={toggleLabel} aria-pressed={drawerOpen ? undefined : collapsed} data-tip={toggleLabel} className={railClass(false)} data-testid="sidebar-toggle">
        <PanelLeft className="size-[19px]" aria-hidden="true" />
      </button>
      <Sep />
      <RailLink href="/home" label="Home" icon="home" on={active === "new"} onNavigate={onNavigate} />
      <button type="button" onClick={onSearch} aria-label="Search" aria-keyshortcuts="Control+K Meta+K" data-tip="Search  ⌘K" className={railClass(false)}>
        <Search className="size-[19px]" aria-hidden="true" />
      </button>
      <RailLink
        href={taskBoardEnabled ? "/tasks/kanban" : "/tasks"}
        label={taskBoardEnabled ? "Task board" : "Tasks"}
        icon={taskBoardEnabled ? "board" : "tasks"}
        on={active === "tasks"}
        onNavigate={onNavigate}
      />
      {chatBadge && (
        <Link
          href={chatApprovals!.href}
          aria-label={`Assistant — ${chatBadge.label}`}
          data-tip={`Assistant — ${chatBadge.label}`}
          data-testid="rail-chat-approvals"
          className={`${railClass(false)} relative`}
          onClick={onNavigate}
        >
          <ShellIconView name="chat" className="size-[19px]" />
          <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-status-needs px-1 text-[10px] font-[650] leading-none text-white" aria-hidden="true">
            {chatBadge.count}
          </span>
        </Link>
      )}
      {workloads.length > 0 && <Sep />}
      {workloads.map((w) => {
        const on = active === `workload:${w.id}`;
        return (
          <Link
            key={w.id}
            href={`/tasks/kanban?workload=${encodeURIComponent(w.id)}`}
            aria-label={`${w.label} tasks`}
            data-tip={w.label}
            aria-current={on ? "page" : undefined}
            className={railClass(on)}
            onClick={onNavigate}
          >
            <WorkloadIcon icon={w.icon} workload={w.id} className="size-[19px]" />
          </Link>
        );
      })}
      <Sep />
      <RailLink href="/files" label="Files" icon="files" on={active === "files"} onNavigate={onNavigate} />
      <RailLink href="/skills" label="Skills" icon="skills" on={active === "skills"} onNavigate={onNavigate} />
      <RailLink href="/repositories" label="Repositories" icon="repos" on={active === "repos"} onNavigate={onNavigate} />
      <RailLink href="/settings/connectors" label="Connectors & Vault" icon="connectors" on={active === "connectors"} onNavigate={onNavigate} />
      <RailLink href="/settings" label="Settings" icon="settings" on={active === "settings"} onNavigate={onNavigate} />
      <div className="flex-1" />
      <Link href="/tasks/new" aria-label="New task" data-tip="New task  N" className={railClass(false, "border border-dashed border-rail-sep")} onClick={onNavigate}>
        <Plus className="size-[19px]" aria-hidden="true" />
      </Link>
      {sidebarHidden && you && (
        <div className="mt-1.5" data-testid="rail-you">
          <YouMenu variant="rail" {...you} />
        </div>
      )}
    </nav>
  );
}
