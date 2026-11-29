"use client";

import { FileText, GitBranch, MessageSquareText } from "lucide-react";
import type { OutputType } from "@/lib/output-type";

export type { OutputType } from "@/lib/output-type";

interface OutputTypeSelectorProps {
  value: OutputType;
  onChange: (v: OutputType) => void;
  /** Limit the cards shown to the current workload's `outputTypes` (src/plugins/types.ts).
   *  Omitted = every output type (legacy/back-compat callers). */
  allowed?: readonly OutputType[];
}

interface OptionConfig {
  value: OutputType;
  icon: typeof FileText;
  title: string;
  description: string;
}

const OPTIONS: OptionConfig[] = [
  {
    value: "repository",
    icon: GitBranch,
    title: "Commit to repository",
    description: "Agent clones repos, writes code, and pushes commits or a PR.",
  },
  {
    value: "file",
    icon: FileText,
    title: "Create file(s)",
    description: "Agent produces documents (markdown, CSV, HTML…) stored in the Files section.",
  },
  {
    // Only offered by the Design workload, so the card describes what it delivers: files.
    value: "design",
    icon: FileText,
    title: "Files",
    description: "Interactive HTML mockups and design notes, viewable in the Files section.",
  },
  {
    value: "result",
    icon: MessageSquareText,
    title: "Result only",
    description: "No files or commits: the agent's answer is shown in the Result section of the task details page.",
  },
];

export function OutputTypeSelector({ value, onChange, allowed }: OutputTypeSelectorProps) {
  const options = allowed ? OPTIONS.filter((o) => allowed.includes(o.value)) : OPTIONS;
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium">Output Type</span>
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2">
        {options.map((opt) => {
          const Icon = opt.icon;
          const selected = value === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => onChange(opt.value)}
              className={`flex flex-col items-start gap-1.5 rounded-lg border px-4 py-3 text-left transition-colors ${
                selected
                  ? "border-primary bg-primary/10 shadow-sm"
                  : "border-border hover:border-border/80 hover:bg-muted/40"
              }`}
            >
              <div className="flex items-center gap-2">
                <Icon
                  size={15}
                  className={selected ? "text-primary" : "text-muted-foreground"}
                />
                <span
                  className={`text-sm font-medium ${selected ? "text-foreground" : "text-muted-foreground"}`}
                >
                  {opt.title}
                </span>
              </div>
              <p className="text-xs text-muted-foreground leading-snug pl-6">
                {opt.description}
              </p>
            </button>
          );
        })}
      </div>
    </div>
  );
}
