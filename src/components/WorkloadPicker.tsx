"use client";

/**
 * The new-task form's first choice: which workload plugin runs the task (coding,
 * design, video, …). Cards like OutputTypeSelector, but the list itself is dynamic —
 * fetched from GET /api/workloads so a disabled plugin never shows up and an
 * enabled-but-not-ready one (no capable worker yet) shows an inline warning instead
 * of silently vanishing.
 *
 * Renders nothing while loading and nothing at all when the API says the picker
 * should be skipped (`showPicker: false` — only the core plugins, coding + general,
 * are enabled, which is covered by the output-type cards already). Callers should
 * leave the workload at its default ("coding") in that case; this component never
 * changes it on their behalf.
 */
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Boxes,
  Clapperboard,
  Code2,
  Palette,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

// Plugin `icon` is a lucide-react component name (data, not JSX — see src/plugins/types.ts).
// Only the names used by shipped plugins need to resolve; Boxes is a safe fallback.
const ICONS: Record<string, LucideIcon> = { Code2, Sparkles, Palette, Clapperboard };

function PluginIcon({ name, className }: { name: string; className?: string }) {
  const Icon = ICONS[name] ?? Boxes;
  return <Icon className={className} />;
}

interface WorkloadRow {
  id: string;
  label: string;
  icon: string;
  description: string;
  core: boolean;
  enabled: boolean;
  ready: boolean;
  readinessLabel: string;
}

interface WorkloadsResponse {
  showPicker: boolean;
  plugins: WorkloadRow[];
}

export interface WorkloadPickerProps {
  value: string;
  onChange: (id: string) => void;
  /** Fired once per successful fetch, so a caller that needs the raw data (e.g. to prefill
   *  a default) doesn't have to fetch /api/workloads a second time. */
  onLoaded?: (data: WorkloadsResponse) => void;
}

export function WorkloadPicker({ value, onChange, onLoaded }: WorkloadPickerProps) {
  const [data, setData] = useState<WorkloadsResponse | null>(null);

  useEffect(() => {
    fetch("/api/workloads")
      .then((r) => r.json())
      .then((d: WorkloadsResponse) => {
        setData(d);
        onLoaded?.(d);
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!data || !data.showPicker) return null;
  const enabled = data.plugins.filter((p) => p.enabled);
  const selected = enabled.find((p) => p.id === value);

  return (
    <Card>
    <CardHeader><CardTitle className="text-base">Workload</CardTitle></CardHeader>
    <CardContent className="flex flex-col gap-2">
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2">
        {enabled.map((p) => {
          const isSelected = value === p.id;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => onChange(p.id)}
              className={`flex flex-col items-start gap-1.5 rounded-lg border px-4 py-3 text-left transition-colors ${
                isSelected
                  ? "border-primary bg-primary/10 shadow-sm"
                  : "border-border hover:border-border/80 hover:bg-muted/40"
              }`}
            >
              <div className="flex items-center gap-2">
                <PluginIcon name={p.icon} className={`size-[15px] ${isSelected ? "text-primary" : "text-muted-foreground"}`} />
                <span className={`text-sm font-medium ${isSelected ? "text-foreground" : "text-muted-foreground"}`}>
                  {p.label}
                </span>
                {!p.ready && (
                  <AlertTriangle className="size-3 text-amber-500" aria-label="Not ready on any worker yet" />
                )}
              </div>
              <p className="text-xs text-muted-foreground leading-snug pl-6">{p.description}</p>
            </button>
          );
        })}
      </div>
      {selected && !selected.ready && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-700 dark:text-amber-400">
          <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />
          <span>
            {selected.readinessLabel || `${selected.label} isn't ready on any worker yet.`}{" "}
            The task will be created and wait in the queue until a capable worker is running.
          </span>
        </div>
      )}
    </CardContent>
    </Card>
  );
}
