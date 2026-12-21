// A status as a coloured word plus a dot ("● Running") — the shell's way of showing status.
// Filled badges are only for Kanban cards (StatusBadge).
import { STATUS_TONE_CLASS, type StatusTone } from "@/lib/shell";

export function StatusWord({ label, tone, dot = true }: { label: string; tone: StatusTone; dot?: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 ${STATUS_TONE_CLASS[tone]}`} data-tone={tone}>
      {dot && <span className="status-dot" data-pulse={tone === "running" ? "true" : undefined} aria-hidden="true" />}
      {label}
    </span>
  );
}

/** The blue "needs you" dot on a row. */
export function NeedsYouDot() {
  return (
    <span className="size-2 shrink-0 rounded-full bg-status-unread" data-testid="needs-you-dot" title="Needs you">
      <span className="sr-only">Needs you</span>
    </span>
  );
}
