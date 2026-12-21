"use client";
// The main area's simple page header: the menu button that opens the drawer (below 900px),
// the section's icon and title, and the small status/help controls on the right.
import { Menu } from "lucide-react";
import type { ShellIcon } from "@/lib/shell";
import { ShellIconView } from "./icons";

export function PageHeader({ title, icon, drawerOpen, onMenu, menuButtonRef, right }: {
  title: string;
  icon: ShellIcon;
  drawerOpen: boolean;
  onMenu: () => void;
  menuButtonRef?: React.Ref<HTMLButtonElement>;
  right?: React.ReactNode;
}) {
  return (
    <header
      id="site-header"
      data-testid="page-header"
      className="sticky top-0 z-20 flex h-16 shrink-0 items-center gap-3 border-b border-[#f2f2f0] bg-background/90 px-4 backdrop-blur-[10px] sm:px-8"
      style={{ boxSizing: "content-box" }}
    >
      <button
        ref={menuButtonRef}
        type="button"
        onClick={onMenu}
        aria-label={drawerOpen ? "Close menu" : "Open menu"}
        aria-expanded={drawerOpen}
        aria-controls="shell-drawer"
        className="shell-menu-btn -ml-1 grid size-[30px] place-items-center rounded-lg text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="drawer-button"
      >
        <Menu className="size-5" aria-hidden="true" />
      </button>
      <ShellIconView name={icon} className="size-5 shrink-0 text-muted-foreground" />
      <span className="truncate text-[19px] font-semibold tracking-[-0.015em]" data-testid="page-title">{title}</span>
      <span className="flex-1" />
      {right && <div className="flex shrink-0 items-center gap-3 text-muted-foreground">{right}</div>}
    </header>
  );
}
