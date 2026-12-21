"use client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useEffect, useState } from "react";
import { useTheme } from "next-themes";
import { FolderOpen, LayoutGrid, LayoutList, Monitor, Moon, Rows2, Rows4, Sun, Table2 } from "lucide-react";
import {
  useViewMode,
  useCompactView,
  useFilesViewMode,
  setViewMode,
  setCompactView,
  setFilesViewMode,
} from "@/lib/use-layout-preferences";

function OptionButton({
  active,
  onClick,
  icon,
  label,
  description,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  description: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`flex flex-1 items-start gap-3 rounded-lg border p-3 text-left transition-colors ${
        active
          ? "border-foreground bg-muted/50"
          : "border-border hover:border-foreground/40 hover:bg-muted/30"
      }`}
    >
      <span className="mt-0.5 text-muted-foreground">{icon}</span>
      <span className="flex flex-col gap-0.5">
        <span className="text-sm font-medium">{label}</span>
        <span className="text-xs text-muted-foreground">{description}</span>
      </span>
    </button>
  );
}

/** Light / Dark / System (next-themes, saved in this browser; see src/components/ThemeProvider.tsx). */
function ThemeCard() {
  const { theme, setTheme } = useTheme();
  // The saved theme is only known on the client: render nothing selected until mounted.
  const [mounted, setMounted] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- client-only value
  useEffect(() => setMounted(true), []);
  const current = mounted ? (theme ?? "system") : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle id="theme" className="text-base scroll-mt-24">Theme</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">Light or dark, or follow your system setting.</p>
        <div className="flex flex-col sm:flex-row gap-3">
          <OptionButton active={current === "system"} onClick={() => setTheme("system")} icon={<Monitor className="size-4" />} label="System" description="Match your device's light or dark mode." />
          <OptionButton active={current === "light"} onClick={() => setTheme("light")} icon={<Sun className="size-4" />} label="Light" description="Always light." />
          <OptionButton active={current === "dark"} onClick={() => setTheme("dark")} icon={<Moon className="size-4" />} label="Dark" description="Always dark." />
        </div>
      </CardContent>
    </Card>
  );
}

export default function LayoutPreferences() {
  const viewMode = useViewMode();
  const compactView = useCompactView();
  const filesViewMode = useFilesViewMode();

  return (
    <div className="flex flex-col gap-4">
      <ThemeCard />
      <Card>
        <CardHeader>
          <CardTitle id="card-arrangement" className="text-base scroll-mt-24">Card arrangement</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            Choose how tasks are arranged on the Tasks page. You can also switch it from the toggle beside the tabs there.
          </p>
          <div className="flex flex-col sm:flex-row gap-3">
            <OptionButton
              active={viewMode === "list"}
              onClick={() => setViewMode("list")}
              icon={<LayoutList className="size-4" />}
              label="List view"
              description="Cards stacked in a single column."
            />
            <OptionButton
              active={viewMode === "grid"}
              onClick={() => setViewMode("grid")}
              icon={<LayoutGrid className="size-4" />}
              label="Grid view"
              description="Cards laid out in a multi-column grid."
            />
            <OptionButton
              active={viewMode === "table"}
              onClick={() => setViewMode("table")}
              icon={<Table2 className="size-4" />}
              label="Table view"
              description="One row per task with sortable columns, for long backlogs."
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="card-density" className="text-base scroll-mt-24">Card density</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            Choose how much detail each card shows. Grid view always uses the compact card.
          </p>
          <div className="flex gap-3">
            <OptionButton
              active={!compactView}
              onClick={() => setCompactView(false)}
              icon={<Rows2 className="size-4" />}
              label="Comfortable"
              description="More spacing and detail per card."
            />
            <OptionButton
              active={compactView}
              onClick={() => setCompactView(true)}
              icon={<Rows4 className="size-4" />}
              label="Compact"
              description="Condensed cards to fit more on screen."
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="files-view" className="text-base scroll-mt-24">Files view</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            Choose how files are displayed on the Files page and when browsing task workspaces. You can also switch it from the icons/list toggle in their toolbars.
          </p>
          <div className="flex gap-3">
            <OptionButton
              active={filesViewMode === "list"}
              onClick={() => setFilesViewMode("list")}
              icon={<LayoutList className="size-4" />}
              label="List"
              description="Files displayed in a detailed list with size and date."
            />
            <OptionButton
              active={filesViewMode === "icons"}
              onClick={() => setFilesViewMode("icons")}
              icon={<FolderOpen className="size-4" />}
              label="Icons"
              description="Files displayed as large icons, like Mac Finder."
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
