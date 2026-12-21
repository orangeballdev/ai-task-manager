"use client";
// The "You" menu at the bottom of the nav: the sidebar footer's avatar + name (expanded
// sidebar and the mobile drawer) and an avatar at the foot of the icon rail (collapsed
// sidebar). Contents come from youMenuEntries() (src/lib/you-menu.ts): account items when
// sign-in is on, Provider health (with its status), Docs, Help, Settings, Sign in/out.
// Base UI's Menu gives it keyboard support (arrows, Home/End, typeahead), Esc / outside-click
// closing, focus return, and keeps the popup inside the viewport (YOU_MENU_POSITION).
import Link from "next/link";
import { BookOpen, CircleQuestionMark, LogIn, LogOut, Settings, Shield, Stethoscope, UserRound, type LucideIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { initialsOf } from "@/lib/shell";
import {
  YOU_MENU_POSITION,
  youMenuAlert,
  youMenuEntries,
  type YouMenuHealth,
  type YouMenuIcon,
  type YouMenuUser,
} from "@/lib/you-menu";
import type { HealthTone } from "@/lib/provider-health-view";

const ICONS: Record<YouMenuIcon, LucideIcon> = {
  account: UserRound,
  security: Shield,
  health: Stethoscope,
  docs: BookOpen,
  help: CircleQuestionMark,
  settings: Settings,
  signin: LogIn,
  signout: LogOut,
};

const TONE_TEXT: Record<HealthTone, string> = {
  unknown: "text-muted-foreground",
  ok: "text-status-ok",
  warn: "text-status-needs",
  bad: "text-status-bad",
};
const TONE_DOT: Record<"warn" | "bad", string> = { warn: "bg-status-needs", bad: "bg-status-bad" };

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring";

export interface YouMenuProps {
  variant: "sidebar" | "rail";
  /** "Require sign-in" (Settings → Security). Off: no sign-in, sign-out or account items. */
  authEnabled: boolean;
  /** The signed-in user (null without a session, or while sign-in is off). */
  user: YouMenuUser | null;
  health: YouMenuHealth | null;
  docsUrl: string;
  onHelp: () => void;
  onNavigate?: () => void;
}

async function signOut() {
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- full reload drops all signed-in UI and client state
  window.location.assign("/login");
}

/** The warning dot on the trigger (unhealthy / rate-limited provider). */
function AlertDot({ alert, className }: { alert: ReturnType<typeof youMenuAlert>; className: string }) {
  if (!alert) return null;
  return <span className={`absolute size-2.5 rounded-full ring-2 ${TONE_DOT[alert.tone]} ${className}`} data-testid="you-alert" data-tone={alert.tone} aria-hidden="true" />;
}

export function YouMenu({ variant, authEnabled, user, health, docsUrl, onHelp, onNavigate }: YouMenuProps) {
  const shownUser = authEnabled ? user : null;
  const displayName = shownUser?.name || shownUser?.email || "You";
  const initials = shownUser ? initialsOf(shownUser.name, shownUser.email) : initialsOf(displayName);
  const alert = youMenuAlert(health);
  const entries = youMenuEntries({ authEnabled, user: shownUser, health, docsUrl });
  const label = alert ? `You — account and help menu. ${alert.label}` : "You — account and help menu";
  const link = (href: string) => <Link href={href} onClick={onNavigate} />;

  const trigger =
    variant === "sidebar" ? (
      <DropdownMenuTrigger
        className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-lg p-1 -m-1 text-left hover:bg-hover ${FOCUS}`}
        aria-label={label}
        title={alert?.label ?? shownUser?.email ?? "You"}
        data-testid="you-menu-trigger"
      >
        <span className="relative grid size-8 shrink-0 place-items-center rounded-full bg-me text-xs font-bold text-me-fg" aria-hidden="true">
          {initials}
          <AlertDot alert={alert} className="-right-0.5 -top-0.5 ring-side" />
        </span>
        <span className="min-w-0 truncate text-sm font-[550]">{displayName}</span>
      </DropdownMenuTrigger>
    ) : (
      <DropdownMenuTrigger
        className={`rail-tip relative grid size-9 place-items-center rounded-[10px] outline-none hover:bg-rail-hover focus-visible:ring-2 focus-visible:ring-focus-soft`}
        aria-label={label}
        data-tip={alert ? `You — ${alert.label}` : "You"}
        data-testid="you-menu-trigger"
      >
        <span className="grid size-7 place-items-center rounded-full bg-me text-[11px] font-bold text-me-fg" aria-hidden="true">
          {initials}
        </span>
        <AlertDot alert={alert} className="right-0.5 top-0.5 ring-rail" />
      </DropdownMenuTrigger>
    );

  return (
    <DropdownMenu>
      {trigger}
      <DropdownMenuContent {...YOU_MENU_POSITION[variant]} className="w-auto min-w-60 max-w-[calc(100vw-16px)]" aria-label="You">
        {entries.map((e) => {
          if (e.kind === "separator") return <DropdownMenuSeparator key={e.id} />;
          if (e.kind === "identity") {
            return (
              <DropdownMenuGroup key="identity">
                <DropdownMenuLabel className="flex flex-col">
                  {e.name && <span className="text-foreground">{e.name}</span>}
                  <span className="truncate text-xs text-muted-foreground">{e.email}</span>
                </DropdownMenuLabel>
              </DropdownMenuGroup>
            );
          }
          const Icon = ICONS[e.icon];
          const content = (
            <>
              <Icon className={`size-4 ${e.tone ? TONE_TEXT[e.tone] : ""}`} aria-hidden="true" />
              <span className="flex min-w-0 flex-col">
                {e.label}
                {e.detail && <span className={`truncate text-xs ${e.tone === "warn" || e.tone === "bad" ? TONE_TEXT[e.tone] : "text-muted-foreground"}`}>{e.detail}</span>}
              </span>
              {(e.tone === "warn" || e.tone === "bad") && <span className={`ml-auto size-2 shrink-0 rounded-full ${TONE_DOT[e.tone]}`} aria-hidden="true" />}
            </>
          );
          const aria = e.detail ? `${e.label}: ${e.detail}` : undefined;
          if (e.action === "help") return <DropdownMenuItem key={e.id} onClick={onHelp}>{content}</DropdownMenuItem>;
          if (e.action === "sign-out") return <DropdownMenuItem key={e.id} onClick={signOut}>{content}</DropdownMenuItem>;
          if (e.external) {
            return (
              <DropdownMenuItem key={e.id} render={<a href={e.href} target="_blank" rel="noopener noreferrer" />} aria-label={aria}>
                {content}
              </DropdownMenuItem>
            );
          }
          return <DropdownMenuItem key={e.id} render={link(e.href!)} aria-label={aria}>{content}</DropdownMenuItem>;
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
