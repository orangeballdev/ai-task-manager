"use client";
// The app's one nav bar. On desktop a dark ~52px icon rail: Search (command palette), Inbox,
// Assistant, Task board, Task list, Agents, pending suggestions,
// Files, Skills, Repositories, Vault, "More" (the remaining
// pages), and at the foot New task and the "You" menu (the only home of Settings). Items are icon-only there, so
// each has an aria-label and a tooltip (hover and keyboard focus). Below 900px the same bar is
// the drawer opened from the page header, wide enough to show each item's label.
import { useState } from "react";
import Link from "next/link";
import { Bot, MoreHorizontal, Plus, Search, X } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { ShellData, ShellIcon } from "@/lib/shell";
import { CONNECTORS_ENABLED } from "@/lib/connectors/registry";
import { chatApprovalsBadge } from "@/lib/assistant-approvals";
import { ShellIconView } from "./icons";
import { YouMenu, type YouMenuProps } from "./YouMenu";

const ITEM =
  "relative flex h-11 w-full shrink-0 items-center gap-3 rounded-[10px] px-3 text-left text-[15px] outline-none transition-colors hover:bg-rail-hover hover:text-white focus-visible:ring-2 focus-visible:ring-focus-soft min-[900px]:h-9 min-[900px]:w-9 min-[900px]:justify-center min-[900px]:px-0";
const ICON = "size-[19px] shrink-0";

function railClass(on: boolean, extra = "") {
  return `${ITEM} ${on ? "bg-rail-on text-white" : "text-rail-fg"} ${extra}`;
}

/** An item's visible name: drawer only (the desktop rail shows it as a tooltip). */
function Label({ children }: { children: React.ReactNode }) {
  return <span className="min-w-0 truncate min-[900px]:hidden" aria-hidden="true">{children}</span>;
}

interface RailBadge {
  count: number;
  /** What the count means ("3 unread"): added to the item's label and tooltip. */
  label: string;
}

function RailLink({ href, label, name = label, icon, on, badge, onNavigate }: {
  href: string;
  /** The visible name (tooltip, drawer). */
  label: string;
  /** The accessible name, when it says more than the label. */
  name?: string;
  icon: React.ReactNode;
  on: boolean;
  badge?: RailBadge | null;
  onNavigate?: () => void;
}) {
  const suffix = badge ? ` — ${badge.label}` : "";
  return (
    <Link href={href} aria-label={`${name}${suffix}`} data-tip={`${label}${suffix}`} aria-current={on ? "page" : undefined} className={railClass(on)} onClick={onNavigate}>
      {icon}
      <Label>{label}</Label>
      {badge && (
        <span
          className="ml-auto grid h-5 min-w-5 place-items-center rounded-full bg-status-needs px-1 text-[11px] font-[650] leading-none text-white min-[900px]:absolute min-[900px]:right-0 min-[900px]:top-0 min-[900px]:h-4 min-[900px]:min-w-4 min-[900px]:text-[10px]"
          aria-hidden="true"
        >
          {badge.count > 99 ? "99+" : badge.count}
        </span>
      )}
    </Link>
  );
}

function Sep() {
  return <div className="my-[7px] h-px w-full shrink-0 bg-rail-sep min-[900px]:w-[22px]" aria-hidden="true" />;
}

/** The pages behind "More". */
const MORE_LINKS: { href: string; label: string; icon: ShellIcon }[] = [
  { href: "/analytics", label: "Analytics", icon: "analytics" },
  { href: "/teams", label: "Teams", icon: "teams" },
  { href: "/webhooks", label: "Webhooks", icon: "webhooks" },
];
const MORE_KEYS = ["analytics", "teams", "webhooks"];

export interface IconRailProps {
  data: Pick<ShellData, "agents" | "needsYouCount" | "inboxUnread" | "chatApprovals" | "taskCount">;
  active: string | null;
  onSearch: () => void;
  /** Closes the drawer (its X button, and following a link). */
  onNavigate?: () => void;
  /** The Task board when it's on (default), else the task list. */
  taskBoardEnabled?: boolean;
  pendingProposals?: number;
  pendingSuggestions?: number;
  you: YouMenuProps;
}

export function IconRail({ data, active, onSearch, onNavigate, taskBoardEnabled = true, pendingProposals = 0, pendingSuggestions = 0, you }: IconRailProps) {
  // One fixed-position tooltip for the whole rail: the item list scrolls on short screens, which
  // would clip a tooltip drawn inside it.
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null);
  const hideTip = () => setTip(null);
  const showTip = (target: EventTarget) => {
    const el = (target as Element).closest<HTMLElement>("[data-tip]");
    if (!el) return hideTip();
    const r = el.getBoundingClientRect();
    setTip({ text: el.dataset.tip!, top: r.top + r.height / 2, left: r.right + 10 });
  };

  const icon = (name: ShellIcon) => <ShellIconView name={name} className={ICON} />;
  const unread = data.inboxUnread ?? data.needsYouCount;
  const chatBadge = chatApprovalsBadge(data.chatApprovals, active);
  const agentsNeedYou = data.agents.filter((a) => a.needsYou).length;
  const tasksLabel = taskBoardEnabled ? "Task board" : "Tasks";

  return (
    <nav
      aria-label="Primary"
      data-testid="icon-rail"
      className="shell-rail z-30 flex shrink-0 flex-col bg-rail text-rail-fg"
      style={{ paddingTop: "max(10px, env(safe-area-inset-top))", paddingBottom: "max(10px, env(safe-area-inset-bottom))" }}
      onMouseOver={(e) => showTip(e.target)}
      onMouseLeave={hideTip}
      onFocus={(e) => { if (e.target.matches(":focus-visible")) showTip(e.target); }}
      onBlur={hideTip}
      onClickCapture={hideTip}
    >
      <div className="flex shrink-0 items-center justify-between px-2 pb-2 min-[900px]:hidden">
        <Link href="/" onClick={onNavigate} className="flex items-center gap-2.5 rounded-md px-3 py-1.5 text-[16.5px] font-semibold text-white outline-none focus-visible:ring-2 focus-visible:ring-focus-soft">
          <Bot className="size-5" aria-hidden="true" />
          Task Manager
        </Link>
        <button type="button" onClick={onNavigate} aria-label="Close menu" className="grid size-9 place-items-center rounded-[10px] outline-none hover:bg-rail-hover hover:text-white focus-visible:ring-2 focus-visible:ring-focus-soft">
          <X className="size-5" aria-hidden="true" />
        </button>
      </div>

      <div className="rail-scroll flex min-h-0 flex-1 flex-col items-center gap-0.5 overflow-y-auto overflow-x-hidden px-2" onScroll={hideTip}>
        <button type="button" onClick={onSearch} aria-label="Search" aria-keyshortcuts="Control+K Meta+K" data-tip="Search  ⌘K" className={railClass(false)}>
          <Search className={ICON} aria-hidden="true" />
          <Label>Search</Label>
        </button>
        <RailLink
          href="/inbox"
          label="Inbox"
          icon={icon("inbox")}
          on={active === "inbox"}
          badge={unread ? { count: unread, label: data.inboxUnread !== undefined ? `${unread} unread` : `${unread} need you` } : null}
          onNavigate={onNavigate}
        />
        {/* While chat actions wait for a decision, Assistant opens the conversation with the oldest one. */}
        <RailLink href={chatBadge ? data.chatApprovals!.href : "/chat"} label="Assistant" icon={icon("chat")} on={active === "chat"} badge={chatBadge} onNavigate={onNavigate} />
        <RailLink
          href={taskBoardEnabled ? "/tasks/kanban" : "/tasks"}
          label={`${tasksLabel} (${data.taskCount})`}
          name={`${tasksLabel}, ${data.taskCount} tasks`}
          icon={icon(taskBoardEnabled ? "board" : "tasks")}
          on={active === "tasks" || (!taskBoardEnabled && active === "task-list")}
          onNavigate={onNavigate}
        />
        {taskBoardEnabled && <RailLink href="/tasks" label="Task list" icon={icon("tasks")} on={active === "task-list"} onNavigate={onNavigate} />}
        <RailLink
          href="/agents"
          label="Agents"
          icon={icon("agents")}
          on={active === "agents"}
          badge={agentsNeedYou ? { count: agentsNeedYou, label: agentsNeedYou === 1 ? "1 needs you" : `${agentsNeedYou} need you` } : null}
          onNavigate={onNavigate}
        />
        {pendingProposals > 0 && (
          <RailLink href="/suggested-tasks" label="Suggested tasks" icon={icon("suggestions")} on={active === "suggested-tasks"} badge={{ count: pendingProposals, label: `${pendingProposals} suggested` }} onNavigate={onNavigate} />
        )}
        {pendingSuggestions > 0 && (
          <RailLink href="/suggestions" label="Suggested rules" icon={icon("suggestions")} on={active === "suggestions"} badge={{ count: pendingSuggestions, label: `${pendingSuggestions} suggested` }} onNavigate={onNavigate} />
        )}
        <Sep />
        <RailLink href="/files" label="Files" icon={icon("files")} on={active === "files"} onNavigate={onNavigate} />
        <RailLink href="/skills" label="Skills" icon={icon("skills")} on={active === "skills"} onNavigate={onNavigate} />
        <RailLink href="/repositories" label="Repositories" icon={icon("repos")} on={active === "repos"} onNavigate={onNavigate} />
        <RailLink href="/settings/connectors" label={CONNECTORS_ENABLED ? "Connectors & Vault" : "Vault"} icon={icon("connectors")} on={active === "connectors"} onNavigate={onNavigate} />
        <DropdownMenu>
          <DropdownMenuTrigger className={railClass(MORE_KEYS.includes(active ?? ""))} aria-label="More pages" data-tip="More">
            <MoreHorizontal className={ICON} aria-hidden="true" />
            <Label>More</Label>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start" sideOffset={8} collisionPadding={8} className="w-auto min-w-48">
            {MORE_LINKS.map((l) => (
              <DropdownMenuItem key={l.href} render={<Link href={l.href} onClick={onNavigate} />}>
                <ShellIconView name={l.icon} className="size-4" />
                {l.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="flex shrink-0 flex-col items-center gap-1.5 px-2 pt-2">
        <Link href="/tasks/new" aria-label="New task" data-tip="New task  N" aria-current={active === "new" ? "page" : undefined} className={railClass(active === "new", "border border-dashed border-rail-sep")} onClick={onNavigate}>
          <Plus className={ICON} aria-hidden="true" />
          <Label>New task</Label>
        </Link>
        <YouMenu {...you} />
      </div>

      {tip && (
        <div className="rail-tooltip" style={{ top: tip.top, left: tip.left }} aria-hidden="true">
          {tip.text}
        </div>
      )}
    </nav>
  );
}
