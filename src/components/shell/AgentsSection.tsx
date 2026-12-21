// The sidebar's Agents section: one row per agent (ShellData.agents, filled by loadShellAgents()
// in src/lib/agents-store.ts) with name, avatar, status word + detail and the needs-you dot, or
// an empty state. `listHref` links the heading to the Agents page; `createHref` (a link) or
// `onCreate` (a callback) enables "New agent".
import Link from "next/link";
import { Filter, Plus, Search } from "lucide-react";
import type { ShellAgent } from "@/lib/shell";
import { STATUS_TONE_CLASS } from "@/lib/shell";
import { NeedsYouDot } from "./StatusWord";

export interface AgentsSectionProps {
  agents: ShellAgent[];
  /** The Agents page, once there is one; the heading is plain text until then. */
  listHref?: string;
  onSearch?: () => void;
  onCreate?: () => void;
  /** Where "New agent" goes (a link); takes precedence over onCreate. */
  createHref?: string;
  onFilter?: () => void;
  onNavigate?: () => void;
}

const COMING_SOON = "Agents are coming soon";

function SectionIcon({ label, onClick, children }: { label: string; onClick?: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-disabled={onClick ? undefined : true}
      title={onClick ? label : `${label} — ${COMING_SOON.toLowerCase()}`}
      className={`grid size-[26px] place-items-center rounded-lg text-muted-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${onClick ? "hover:bg-hover hover:text-foreground" : "cursor-default opacity-60"}`}
    >
      {children}
    </button>
  );
}

export function AgentsSection({ agents, listHref, onSearch, onCreate, createHref, onFilter, onNavigate }: AgentsSectionProps) {
  return (
    <section className="mb-4" aria-labelledby="shell-agents-heading" data-testid="agents-section">
      <div className="flex items-center justify-between py-1.5 pl-2.5 pr-1.5 text-[13px] font-[550] text-muted-foreground">
        {listHref ? (
          <Link id="shell-agents-heading" href={listHref} onClick={onNavigate} className="hover:text-foreground">Agents</Link>
        ) : (
          <span id="shell-agents-heading">Agents</span>
        )}
        <span className="flex opacity-85">
          <SectionIcon label="Search agents" onClick={onSearch}><Search className="size-[15px]" /></SectionIcon>
          <SectionIcon label="New agent" onClick={onCreate}><Plus className="size-[15px]" /></SectionIcon>
          <SectionIcon label="Filter agents" onClick={onFilter}><Filter className="size-[15px]" /></SectionIcon>
        </span>
      </div>
      {agents.length === 0 ? (
        <p className="px-2.5 pb-1 text-[13px] leading-snug text-muted-foreground" data-testid="agents-empty">
          No agents yet. An agent keeps working toward a goal on a schedule.
        </p>
      ) : (
        agents.map((a) => (
          <Link
            key={a.id}
            href={a.href}
            onClick={onNavigate}
            className="flex items-center gap-[11px] rounded-pill px-2.5 py-[7px] outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="grid size-7 shrink-0 place-items-center rounded-lg text-[11px] font-bold" style={{ background: a.avatarBg, color: a.avatarFg }} aria-hidden="true">
              {a.initials}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14.5px]">{a.name}</span>
              <span className="block truncate text-[12.5px] text-muted-foreground">
                <span className={STATUS_TONE_CLASS[a.tone]}>
                  <span className="status-dot mr-1.5 align-[1px]" aria-hidden="true" />
                  {a.statusLabel}
                </span>
                {a.detail ? ` · ${a.detail}` : ""}
              </span>
            </span>
            {a.needsYou && <NeedsYouDot />}
          </Link>
        ))
      )}
      {createHref ? (
        <Link
          href={createHref}
          onClick={onNavigate}
          className="flex w-full items-center gap-[11px] rounded-pill px-2.5 py-[7px] text-left text-sm text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="grid size-7 place-items-center rounded-lg border border-dashed border-line2" aria-hidden="true">
            <Plus className="size-[15px]" />
          </span>
          New agent
        </Link>
      ) : (
        <button
          type="button"
          onClick={onCreate}
          aria-disabled={onCreate ? undefined : true}
          title={onCreate ? "New agent" : COMING_SOON}
          className={`flex w-full items-center gap-[11px] rounded-pill px-2.5 py-[7px] text-left text-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring ${onCreate ? "hover:bg-hover hover:text-foreground" : "cursor-default"}`}
        >
          <span className="grid size-7 place-items-center rounded-lg border border-dashed border-line2" aria-hidden="true">
            <Plus className="size-[15px]" />
          </span>
          New agent
          {!onCreate && <span className="ml-auto rounded-md bg-soft px-1.5 py-0.5 text-[11px] font-medium">Soon</span>}
        </button>
      )}
    </section>
  );
}
