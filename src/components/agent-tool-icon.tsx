// Icons for Files → Agent tools items that aren't single files: plugin downloads are tools,
// not documents (FFmpeg is a command-line program, speech-to-text listens, voiceover speaks,
// motion graphics renders video), and pip/npm packages get a package icon. Files (Library
// files, approved downloads) use the normal file icons.
import { Clapperboard, Mic, Package, Speech, SquareTerminal } from "lucide-react";
import type { AgentToolInfo } from "@/lib/file-tree";

const COMPONENT_ICONS: Record<string, { icon: typeof Package; color: string }> = {
  ffmpeg: { icon: SquareTerminal, color: "text-slate-300" },
  whisper: { icon: Mic, color: "text-rose-400" },
  tts: { icon: Speech, color: "text-sky-400" },
  hyperframes: { icon: Clapperboard, color: "text-violet-400" },
};

/** The icon for a non-file Agent tools entry, or null when it's a file (use the file icon). */
export function agentToolIcon(info: AgentToolInfo, size: string): React.ReactNode | null {
  if (info.kind === "library" || (info.kind === "package" && info.subtype === "file")) return null;
  if (info.kind === "package") return <Package className={`${size} text-amber-600 shrink-0`} />;
  const { icon: Icon, color } = COMPONENT_ICONS[info.subtype ?? ""] ?? { icon: Package, color: "text-muted-foreground" };
  return <Icon className={`${size} ${color} shrink-0`} />;
}

export const AGENT_TOOL_STATUS_LABELS: Record<string, string> = {
  installing: "Downloading…",
  queued: "Queued",
  removing: "Removing…",
  failed: "Failed",
  system: "On the worker",
};
