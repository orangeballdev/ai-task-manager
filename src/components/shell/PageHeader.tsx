"use client";
// The main area's simple page header: the menu button that opens the drawer (below 900px),
// and the section's icon and title. (Provider health, Docs, Help and Sign in moved into the
// "You" menu at the bottom of the nav.)
import { Menu } from "lucide-react";
import type { ShellIcon } from "@/lib/shell";
import { ShellIconView } from "./icons";

export function PageHeader({ title, icon, drawerOpen, onMenu, menuButtonRef }: {
  title: string;
  icon: ShellIcon;
  drawerOpen: boolean;
  onMenu: () => void;
  menuButtonRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <header
      id="site-header"
      data-testid="page-header"
      className="sticky top-0 z-20 flex h-16 shrink-0 items-center gap-3 border-b border-tag bg-background/90 px-4 backdrop-blur-[10px] sm:px-8"
      style={{ boxSizing: "content-box" }}
    >
      <button
        ref={menuButtonRef}
        type="button"
        onClick={onMenu}
        aria-label={drawerOpen ? "Close menu" : "Open menu"}
        aria-expanded={drawerOpen}
        aria-controls="shell-drawer"
        className="shell-menu-btn -ml-2.5 grid size-11 shrink-0 place-items-center rounded-lg text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="drawer-button"
      >
        <Menu className="size-5" aria-hidden="true" />
      </button>
      <ShellIconView name={icon} className="size-5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate text-[19px] font-semibold tracking-[-0.015em]" data-testid="page-title">{title}</span>
    </header>
  );
}
