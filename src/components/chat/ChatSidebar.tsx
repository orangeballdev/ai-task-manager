"use client";
// The conversation list: "New chat" and the "Manage history" menu (delete all / older
// chats, auto-delete), then the caller's conversations grouped by date, each with rename /
// delete, and a spinner on those with a reply running (it runs on the server, so it keeps
// going when the chat isn't open). On small screens it's a drawer over the chat.
import { useState } from "react";
import { History, Loader2, MessageSquarePlus, MoreHorizontal, Pencil, Trash2, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { groupConversations, type ConversationListItem } from "@/lib/assistant-chat";
import { AUTO_DELETE_CHOICES, HISTORY_AGE_CHOICES, describeDays } from "@/lib/assistant-history";

interface Props {
  conversations: ConversationListItem[];
  activeId: string | null;
  loading?: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
  /** "Manage history": delete every chat / chats not active for `days`, and the auto-delete setting. */
  onDeleteAll?: () => void;
  onDeleteOlderThan?: (days: number) => void;
  autoDeleteDays?: number | null;
  onAutoDeleteChange?: (days: number | null) => void;
  /** Small screens: whether the drawer is open. */
  open?: boolean;
  onClose?: () => void;
  now?: Date;
}

function ConversationRow({
  c,
  active,
  onSelect,
  onRename,
  onDelete,
}: {
  c: ConversationListItem;
  active: boolean;
  onSelect: () => void;
  onRename: (title: string) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.title);
  if (editing) {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const t = draft.trim();
          if (t && t !== c.title) onRename(t);
          setEditing(false);
        }}
        className="px-1"
      >
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => setEditing(false)}
          onKeyDown={(e) => e.key === "Escape" && setEditing(false)}
          aria-label="Conversation title"
          className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm focus:outline-none focus:border-foreground/30"
        />
      </form>
    );
  }
  return (
    <div
      data-testid="conversation-row"
      className={`group relative flex items-center rounded-lg text-sm transition-colors ${
        active ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
      }`}
    >
      <button type="button" onClick={onSelect} className="min-w-0 flex-1 touch:min-h-11 truncate px-3 py-2 text-left" aria-current={active ? "page" : undefined}>
        {c.title}
      </button>
      {c.running && (
        <span data-testid="conversation-running" className="mr-1 shrink-0 text-muted-foreground" title="The assistant is replying…" aria-label="Replying">
          <Loader2 className="size-3.5 animate-spin" />
        </span>
      )}
      {c.source === "slack" && (
        <span
          data-testid="conversation-source"
          className="mr-1 shrink-0 rounded-full bg-muted-foreground/15 px-1.5 text-[10px] font-medium text-muted-foreground"
          title="Started in Slack: replies and approvals there and here share this conversation"
        >
          Slack
        </span>
      )}
      {c.source === "webhook" && (
        <span
          data-testid="conversation-source"
          className="mr-1 shrink-0 rounded-full bg-muted-foreground/15 px-1.5 text-[10px] font-medium text-muted-foreground"
          title="Started by a webhook: it ran without anyone watching, and its actions were approved automatically within the webhook's guardrails"
        >
          Webhook
        </span>
      )}
      {c.pendingActions > 0 && (
        <span
          className="mr-1 shrink-0 rounded-full bg-status-needs-bg px-1.5 text-[10px] font-medium text-status-needs"
          title={`${c.pendingActions} action(s) waiting for your approval`}
        >
          {c.pendingActions}
        </span>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`Options for ${c.title}`}
          className={`mr-1 touch:mr-0 flex size-7 touch:size-11 shrink-0 items-center justify-center rounded-md hover:bg-background/60 ${
            active ? "opacity-100" : "opacity-100 sm:opacity-0 sm:group-hover:opacity-100 touch:opacity-100"
          }`}
        >
          <MoreHorizontal className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-36">
          <DropdownMenuItem
            onClick={() => {
              setDraft(c.title);
              setEditing(true);
            }}
          >
            <Pencil className="size-3.5" /> Rename
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onDelete} className="text-red-400 focus:text-red-400">
            <Trash2 className="size-3.5" /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** The sidebar's "Manage history" menu (the history icon beside "New chat"). */
export function ManageHistoryMenu({
  hasConversations,
  onDeleteAll,
  onDeleteOlderThan,
  autoDeleteDays,
  onAutoDeleteChange,
}: {
  hasConversations: boolean;
  onDeleteAll?: () => void;
  onDeleteOlderThan?: (days: number) => void;
  autoDeleteDays?: number | null;
  onAutoDeleteChange?: (days: number | null) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Manage history"
        title="Manage history"
        data-testid="manage-history"
        className="flex size-8 touch:size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <History className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Manage history</DropdownMenuLabel>
          {onDeleteOlderThan && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Trash2 className="size-3.5" /> Delete chats older than…
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {HISTORY_AGE_CHOICES.map((days) => (
                  <DropdownMenuItem key={days} onClick={() => onDeleteOlderThan(days)}>
                    {describeDays(days)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {onDeleteAll && (
            <DropdownMenuItem variant="destructive" disabled={!hasConversations} onClick={onDeleteAll}>
              <Trash2 className="size-3.5" /> Delete all chats
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
        {onAutoDeleteChange && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <span className="flex-1">Auto-delete chats</span>
                <span className="text-xs text-muted-foreground">{autoDeleteDays ? `> ${describeDays(autoDeleteDays)}` : "Never"}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-44">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Delete chats inactive for</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={autoDeleteDays ? String(autoDeleteDays) : "never"}
                    onValueChange={(v) => onAutoDeleteChange(v === "never" ? null : Number(v))}
                  >
                    {AUTO_DELETE_CHOICES.map((days) => (
                      <DropdownMenuRadioItem key={days ?? "never"} value={days ? String(days) : "never"}>
                        {days ? describeDays(days) : "Never"}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ChatSidebar({
  conversations,
  activeId,
  loading,
  onSelect,
  onNew,
  onRename,
  onDelete,
  onDeleteAll,
  onDeleteOlderThan,
  autoDeleteDays,
  onAutoDeleteChange,
  open,
  onClose,
  now,
}: Props) {
  const groups = groupConversations(conversations, now);
  return (
    <>
      {open && <div className="fixed inset-0 z-30 bg-black/50 md:hidden" onClick={onClose} aria-hidden="true" />}
      <aside
        data-testid="chat-sidebar"
        className={`flex w-72 shrink-0 flex-col border-r border-border bg-muted/20 md:static md:z-auto md:flex md:translate-x-0 md:rounded-l-xl ${
          open ? "fixed inset-y-0 left-0 z-40 max-w-[85vw] translate-x-0 bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-xl md:p-0" : "hidden"
        }`}
      >
        <div className="flex items-center gap-2 p-3">
          <button
            type="button"
            onClick={onNew}
            className="flex touch:min-h-11 flex-1 items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium text-foreground hover:bg-muted transition-colors"
          >
            <span className="flex size-6 items-center justify-center rounded-full bg-brand text-primary-foreground">
              <MessageSquarePlus className="size-3.5" />
            </span>
            New chat
          </button>
          {(onDeleteAll || onDeleteOlderThan || onAutoDeleteChange) && (
            <ManageHistoryMenu
              hasConversations={conversations.length > 0}
              onDeleteAll={onDeleteAll}
              onDeleteOlderThan={onDeleteOlderThan}
              autoDeleteDays={autoDeleteDays}
              onAutoDeleteChange={onAutoDeleteChange}
            />
          )}
          {onClose && (
            <button type="button" onClick={onClose} aria-label="Close conversations" className="flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted md:hidden">
              <X className="size-4" />
            </button>
          )}
        </div>
        <nav className="flex-1 overflow-y-auto px-2 pb-3" aria-label="Conversations">
          {loading && conversations.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">Loading…</p>}
          {!loading && conversations.length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">No conversations yet. Your chats will show up here.</p>
          )}
          {groups.map((g) => (
            <div key={g.label} className="mb-3">
              <p className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">{g.label}</p>
              <div className="flex flex-col gap-0.5">
                {g.items.map((c) => (
                  <ConversationRow
                    key={c.id}
                    c={c}
                    active={c.id === activeId}
                    onSelect={() => onSelect(c.id)}
                    onRename={(t) => onRename(c.id, t)}
                    onDelete={() => onDelete(c.id)}
                  />
                ))}
              </div>
            </div>
          ))}
        </nav>
      </aside>
    </>
  );
}
