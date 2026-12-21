"use client";
// The light secondary sidebar: "Task Manager" header with a "…" menu (the pages that used
// to sit in the top nav), primary nav (Inbox with its needs-you badge, Tasks, New), the
// Agents section (empty until the Agent feature fills it), Recent tasks, and the footer
// (avatar, name, this month's spend, Settings and feedback).
import Link from "next/link";
import { Bot, LogOut, MessageSquareText, MoreHorizontal, Plus, Settings, Shield, UserRound } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatSpend, initialsOf, type ShellData, type ShellIcon } from "@/lib/shell";
import { chatApprovalsBadge } from "@/lib/assistant-approvals";
import { AgentsSection } from "./AgentsSection";
import { RecentTaskRow } from "./RecentTaskRow";
import { ShellIconView } from "./icons";

export interface ShellUser {
  name: string | null;
  email: string;
}

export interface SidebarProps {
  data: ShellData;
  active: string | null;
  /** The task page being viewed (highlights its Recent row). */
  activeTaskId: string | null;
  user: ShellUser | null;
  taskBoardEnabled: boolean;
  pendingProposals: number;
  pendingSuggestions: number;
  docsUrl: string;
  feedbackUrl: string;
  onNavigate?: () => void;
}

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring";

function NavItem({ href, icon, label, on, badge, count, onNavigate, badgeLabel }: {
  href: string; icon: ShellIcon; label: string; on: boolean; badge?: number; count?: number; onNavigate?: () => void; badgeLabel?: string;
}) {
  return (
    <Link
      href={href}
      onClick={onNavigate}
      aria-current={on ? "page" : undefined}
      className={`flex h-[38px] items-center gap-[11px] rounded-pill px-2.5 text-[15px] transition-colors ${FOCUS} ${on ? "bg-pill font-[550] text-foreground" : "text-[var(--duet-text2)] hover:bg-hover"}`}
    >
      <ShellIconView name={icon} className={`size-[18px] ${on ? "text-foreground" : "text-muted-foreground"}`} />
      {label}
      {badge ? (
        <span className="ml-auto grid h-5 min-w-5 place-items-center rounded-[10px] bg-status-needs px-1.5 text-[11.5px] font-[650] text-white" aria-label={badgeLabel ?? `${badge} need you`}>
          {badge}
        </span>
      ) : count !== undefined ? (
        <span className="ml-auto text-[13px] text-muted-foreground" aria-label={`${count} tasks`}>{count}</span>
      ) : null}
    </Link>
  );
}

const MENU_LINKS: { href: string; label: string; icon: ShellIcon }[] = [
  { href: "/tasks", label: "Task list", icon: "tasks" },
  { href: "/chat", label: "Assistant chat", icon: "chat" },
  { href: "/analytics", label: "Analytics", icon: "analytics" },
  { href: "/teams", label: "Teams", icon: "teams" },
  { href: "/webhooks", label: "Webhooks", icon: "webhooks" },
];

export function Sidebar({ data, active, activeTaskId, user, taskBoardEnabled, pendingProposals, pendingSuggestions, docsUrl, feedbackUrl, onNavigate }: SidebarProps) {
  const tasksHref = taskBoardEnabled ? "/tasks/kanban" : "/tasks";
  const displayName = user?.name || user?.email || "You";
  // Pending chat approvals: an orange count on Assistant (not on /chat, where the banner shows them).
  const chatBadge = chatApprovalsBadge(data.chatApprovals, active);

  async function signOut() {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- full reload drops all signed-in UI and client state
    window.location.assign("/login");
  }

  const item = (href: string) => <Link href={href} onClick={onNavigate} />;

  return (
    <aside
      aria-label="Navigation"
      data-testid="sidebar"
      className="shell-side flex w-[var(--duet-side-w)] shrink-0 flex-col border-r border-line bg-side"
      style={{ paddingTop: "env(safe-area-inset-top)" }}
    >
      <div className="flex items-center justify-between pb-2.5 pl-5 pr-4 pt-4">
        <Link href="/home" onClick={onNavigate} className={`flex items-center gap-[9px] rounded-md text-[16.5px] font-semibold tracking-[-0.01em] ${FOCUS}`}>
          <Bot className="size-5 text-brand" aria-hidden="true" />
          Task Manager
        </Link>
        <DropdownMenu>
          <DropdownMenuTrigger className={`grid size-[30px] place-items-center rounded-lg text-muted-foreground hover:bg-hover hover:text-foreground ${FOCUS}`} aria-label="Workspace menu" title="Workspace menu">
            <MoreHorizontal className="size-[18px]" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52">
            <DropdownMenuGroup>
              {MENU_LINKS.map((l) => (
                <DropdownMenuItem key={l.href} render={item(l.href)}>
                  <ShellIconView name={l.icon} className="size-4" />
                  {l.label}
                </DropdownMenuItem>
              ))}
              {pendingProposals > 0 && (
                <DropdownMenuItem render={item("/suggested-tasks")}>
                  <ShellIconView name="suggestions" className="size-4" />
                  Suggested tasks
                  <span className="ml-auto text-xs text-muted-foreground">{pendingProposals}</span>
                </DropdownMenuItem>
              )}
              {pendingSuggestions > 0 && (
                <DropdownMenuItem render={item("/suggestions")}>
                  <ShellIconView name="suggestions" className="size-4" />
                  Suggested rules
                  <span className="ml-auto text-xs text-muted-foreground">{pendingSuggestions}</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem render={<a href={docsUrl} target="_blank" rel="noopener noreferrer" />}>
              <ShellIconView name="docs" className="size-4" />
              Docs
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        <nav aria-label="Primary" className="mb-[18px] mt-1 flex flex-col gap-px">
          <NavItem href="/inbox" icon="inbox" label="Inbox" on={active === "inbox"} badge={data.needsYouCount} onNavigate={onNavigate} />
          <NavItem href={tasksHref} icon="board" label="Tasks" on={active === "tasks"} count={data.taskCount} onNavigate={onNavigate} />
          <NavItem href="/home" icon="new" label="New" on={active === "new"} onNavigate={onNavigate} />
          <NavItem
            href={chatBadge ? data.chatApprovals!.href : "/chat"}
            icon="chat"
            label="Assistant"
            on={active === "chat"}
            badge={chatBadge?.count}
            badgeLabel={chatBadge?.label}
            onNavigate={onNavigate}
          />
          {pendingProposals > 0 && (
            <NavItem href="/suggested-tasks" icon="suggestions" label="Suggested tasks" on={active === "suggested-tasks"} badge={pendingProposals} badgeLabel={`${pendingProposals} suggested`} onNavigate={onNavigate} />
          )}
          {pendingSuggestions > 0 && (
            <NavItem href="/suggestions" icon="suggestions" label="Suggested rules" on={active === "suggestions"} badge={pendingSuggestions} badgeLabel={`${pendingSuggestions} suggested`} onNavigate={onNavigate} />
          )}
        </nav>

        <AgentsSection agents={data.agents} listHref="/agents" createHref="/agents?new=1" onNavigate={onNavigate} />

        <section aria-labelledby="shell-recent-heading" className="mb-4">
          <div className="flex items-center justify-between py-1.5 pl-2.5 pr-1.5 text-[13px] font-[550] text-muted-foreground">
            <span id="shell-recent-heading">Recent</span>
            <Link href="/tasks/new" onClick={onNavigate} aria-label="New task" title="New task" className={`grid size-[26px] place-items-center rounded-lg hover:bg-hover hover:text-foreground ${FOCUS}`}>
              <Plus className="size-[15px]" aria-hidden="true" />
            </Link>
          </div>
          {data.recent.length === 0 ? (
            <p className="px-2.5 text-[13px] text-muted-foreground">No tasks yet.</p>
          ) : (
            data.recent.map((t) => <RecentTaskRow key={t.id} task={t} active={t.id === activeTaskId} onNavigate={onNavigate} />)
          )}
          <Link href={tasksHref} onClick={onNavigate} className={`block rounded-md px-2.5 py-1.5 text-[13.5px] text-muted-foreground hover:text-foreground ${FOCUS}`}>
            Show all
          </Link>
        </section>
      </div>

      <div className="flex items-center gap-2.5 border-t border-line py-3 pl-4 pr-3" style={{ paddingBottom: "max(12px, env(safe-area-inset-bottom))" }}>
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {user ? (
            <DropdownMenu>
              <DropdownMenuTrigger className={`grid size-8 shrink-0 place-items-center rounded-full bg-me text-xs font-bold text-me-fg ${FOCUS}`} aria-label="Account" title={user.email}>
                {initialsOf(user.name, user.email)}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="top" className="min-w-56">
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="flex flex-col">
                    {user.name && <span className="text-foreground">{user.name}</span>}
                    <span className="truncate text-xs text-muted-foreground">{user.email}</span>
                  </DropdownMenuLabel>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem render={item("/settings/account")}>
                  <UserRound className="size-4" />
                  Account &amp; passkeys
                </DropdownMenuItem>
                <DropdownMenuItem render={item("/settings/security")}>
                  <Shield className="size-4" />
                  Security &amp; sign-in log
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={signOut}>
                  <LogOut className="size-4" />
                  Sign out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span className="grid size-8 shrink-0 place-items-center rounded-full bg-me text-xs font-bold text-me-fg" aria-hidden="true">
              {initialsOf(displayName)}
            </span>
          )}
          <div className="min-w-0">
            <div className="truncate text-sm font-[550]">{displayName}</div>
            <Link href="/analytics" onClick={onNavigate} className={`block truncate rounded text-[12.5px] text-muted-foreground hover:text-foreground ${FOCUS}`} data-testid="month-spend">
              {formatSpend(data.monthSpend)} this month
            </Link>
          </div>
        </div>
        <Link href="/settings" onClick={onNavigate} aria-label="Settings" title="Settings" className={`grid size-[30px] place-items-center rounded-lg text-muted-foreground hover:bg-hover hover:text-foreground ${FOCUS}`}>
          <Settings className="size-[18px]" aria-hidden="true" />
        </Link>
        <a href={feedbackUrl} target="_blank" rel="noopener noreferrer" aria-label="Send feedback" title="Send feedback" className={`grid size-[30px] place-items-center rounded-lg text-muted-foreground hover:bg-hover hover:text-foreground ${FOCUS}`}>
          <MessageSquareText className="size-[18px]" aria-hidden="true" />
        </a>
      </div>
    </aside>
  );
}
