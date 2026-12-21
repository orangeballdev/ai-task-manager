// Icons for the Calm Duet shell. Route/nav keys (ShellIcon, src/lib/shell.ts) and workload
// plugin icon names (lucide names, data in the plugin manifests) map to lucide components.
import {
  Activity, Bot, BookOpen, Boxes, Clapperboard, Code2, Columns3, FileText, Folder, GitBranch,
  Home, Inbox, KeyRound, LayoutList, Lightbulb, MessageSquare, Palette,
  Settings, Sparkles, SquarePen, Users, Webhook, Wand2, type LucideIcon, type LucideProps,
} from "lucide-react";
import type { ShellIcon } from "@/lib/shell";

export const SHELL_ICONS: Record<ShellIcon, LucideIcon> = {
  home: Home,
  inbox: Inbox,
  tasks: LayoutList,
  board: Columns3,
  new: SquarePen,
  chat: MessageSquare,
  files: Folder,
  skills: Wand2,
  repos: GitBranch,
  connectors: KeyRound,
  settings: Settings,
  analytics: Activity,
  teams: Users,
  webhooks: Webhook,
  suggestions: Lightbulb,
  docs: BookOpen,
  task: FileText,
  agents: Bot,
};

const WORKLOAD_ICONS: Record<string, LucideIcon> = { Code2, Sparkles, Palette, Clapperboard };
/** Plugin id → icon, for callers that only have the task's workload id. */
const WORKLOAD_ID_ICONS: Record<string, LucideIcon> = { coding: Code2, general: Sparkles, design: Palette, video: Clapperboard };

export function ShellIconView({ name, ...props }: { name: ShellIcon | `workload:${string}` } & LucideProps) {
  const Icon = name.startsWith("workload:") ? (WORKLOAD_ID_ICONS[name.slice(9)] ?? Boxes) : SHELL_ICONS[name as ShellIcon] ?? Home;
  return <Icon aria-hidden="true" {...props} />;
}

/** A workload's icon, by plugin icon name ("Code2") or plugin id ("coding"). */
export function WorkloadIcon({ icon, workload, ...props }: { icon?: string; workload?: string } & LucideProps) {
  const Icon = (icon && WORKLOAD_ICONS[icon]) || (workload && WORKLOAD_ID_ICONS[workload]) || Boxes;
  return <Icon aria-hidden="true" {...props} />;
}

