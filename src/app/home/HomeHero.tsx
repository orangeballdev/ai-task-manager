"use client";
// The Home hero: one prompt whose removable chips pick the workload and the repo (from the
// enabled workloads and saved repositories), with the chat reply box's provider / model /
// effort pickers (ChatModelPicker, same state hook). Submitting opens the assistant chat with
// the prompt, chips and picks pre-filled; the chat sends it as its first message with those
// picks and turns it into tasks (src/lib/shell.ts → /chat?q=…&provider=…&model=…&effort=…).
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowUp, GitBranch, Plus, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { WorkloadIcon } from "@/components/shell/icons";
import { ChatModelPicker, useChatModelChoice } from "@/components/chat/ChatModelPicker";
import { assistantHrefFor, INITIAL_COMPOSER, type ShellWorkload } from "@/lib/shell";

export interface RepoChoice {
  alias: string;
  url: string;
}

const EXAMPLES: Record<string, string> = {
  coding: "Fix the flaky test in the checkout flow and open a PR",
  general: "Write a weekly report of signups and churn",
  design: "Mock up a settings page with a left-hand nav",
  video: "Cut 3 short reels from the latest footage",
};

function Chip({ children, onRemove, label }: { children: React.ReactNode; onRemove: () => void; label: string }) {
  return (
    <span className="inline-flex h-[30px] items-center gap-1.5 rounded-[9px] bg-chip pl-2.5 pr-1.5 text-[13.5px] font-[550] text-[var(--duet-text2)]" data-testid="prompt-chip">
      {children}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${label}`}
        title="Remove"
        className="grid size-5 place-items-center rounded-md text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </span>
  );
}

export function HomeHero({ workloads, repos }: {
  workloads: ShellWorkload[];
  repos: RepoChoice[];
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  // Always start empty: chips are only what the user picked for this prompt (never a default
  // workload, the last-used repo or anything remembered between page loads).
  const [workload, setWorkload] = useState<string | null>(INITIAL_COMPOSER.workload);
  const [repo, setRepo] = useState<string | null>(INITIAL_COMPOSER.repo);
  const [submitting, setSubmitting] = useState(false);
  // Same defaults as a new chat: automatic provider, the connection's own model, medium effort.
  const { providerChoice, modelChoice, effort, pickerProps } = useChatModelChoice();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const wl = workloads.find((w) => w.id === workload) ?? null;
  const rp = repos.find((r) => r.url === repo) ?? null;

  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (!text.trim() || submitting) return;
    setSubmitting(true);
    router.push(assistantHrefFor({ text, workload, repo, providerId: providerChoice, model: modelChoice, effort }));
  }

  return (
    <section
      aria-labelledby="home-hero-title"
      className="relative overflow-hidden rounded-[24px] border border-hero-line bg-hero px-5 pb-[120px] pt-7 sm:px-12 sm:pb-[130px] sm:pt-10"
    >
      <h2 id="home-hero-title" className="mb-2 text-[30px] font-semibold leading-[1.1] tracking-[-0.025em] sm:text-[40px]">
        What should your agents work on?
      </h2>
      <p className="mb-[26px] max-w-[640px] text-base text-[var(--duet-text2)]">
        Describe a task or a goal. The assistant turns it into tasks on the board.
      </p>
      <form
        onSubmit={submit}
        className="relative z-[2] max-w-[860px] rounded-[20px] border border-line2 bg-background pb-3 pl-[18px] pr-3.5 pt-3.5 shadow-[0_1px_0_rgba(0,0,0,.02),0_8px_30px_-12px_rgba(60,40,120,.18)] dark:shadow-none focus-within:border-focus-soft"
        onClick={(e) => { if (e.target === e.currentTarget) inputRef.current?.focus(); }}
      >
        <div className="mb-1.5 flex flex-wrap gap-[7px]">
          {wl && (
            <Chip label={`workload ${wl.label}`} onRemove={() => setWorkload(null)}>
              <WorkloadIcon icon={wl.icon} workload={wl.id} className="size-3.5" />
              {wl.label}
            </Chip>
          )}
          {rp && (
            <Chip label={`repository ${rp.alias}`} onRemove={() => setRepo(null)}>
              <GitBranch className="size-3.5" aria-hidden="true" />
              <span className="font-mono text-[12.5px]">{rp.alias}</span>
            </Chip>
          )}
          {(workloads.length > 0 || repos.length > 0) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className="inline-flex h-[30px] items-center gap-1.5 rounded-[9px] border border-dashed border-line2 px-2.5 text-[13.5px] font-[550] text-muted-foreground outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Choose repo or workload"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                Repo or workload
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 min-w-60 overflow-y-auto">
                {workloads.length > 0 && (
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Workload</DropdownMenuLabel>
                    {workloads.map((w) => (
                      <DropdownMenuItem key={w.id} onClick={() => setWorkload(w.id)}>
                        <WorkloadIcon icon={w.icon} workload={w.id} className="size-4" />
                        {w.label}
                        {workload === w.id && <span className="ml-auto text-xs text-brand">✓</span>}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                )}
                {workloads.length > 0 && repos.length > 0 && <DropdownMenuSeparator />}
                {repos.length > 0 && (
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Repository</DropdownMenuLabel>
                    {repos.map((r) => (
                      <DropdownMenuItem key={r.url} onClick={() => setRepo(r.url)}>
                        <GitBranch className="size-4" />
                        <span className="font-mono text-[13px]">{r.alias}</span>
                        {repo === r.url && <span className="ml-auto text-xs text-brand">✓</span>}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        <textarea
          ref={inputRef}
          name="q"
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) submit(e);
          }}
          placeholder="Describe the task or goal…"
          aria-label="Describe the task or goal"
          className="min-h-[84px] w-full resize-none bg-transparent py-1.5 text-[18px] leading-normal text-foreground outline-none placeholder:text-faint"
        />
        <div className="flex items-center gap-1.5">
          <div className="flex min-w-0 flex-1 items-center text-xs text-muted-foreground">
            <ChatModelPicker {...pickerProps} disabled={submitting} />
          </div>
          <span className="mr-1.5 hidden whitespace-nowrap text-[12.5px] text-faint md:inline">
            Shift+<kbd className="rounded-[5px] border border-b-2 border-line2 px-1 text-[11.5px] text-muted-foreground">↵</kbd> new line ·{" "}
            <kbd className="rounded-[5px] border border-b-2 border-line2 px-1 text-[11.5px] text-muted-foreground">↵</kbd> to send
          </span>
          <button
            type="submit"
            disabled={!text.trim() || submitting}
            aria-label="Send to the assistant"
            title="Send"
            className="grid size-[38px] flex-none place-items-center rounded-xl bg-primary text-primary-foreground outline-none transition hover:brightness-125 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-40"
          >
            <ArrowUp className="size-[18px]" aria-hidden="true" />
          </button>
        </div>
      </form>
      {workloads.length > 0 && (
        <div className="relative z-[2] mt-3.5 flex flex-wrap gap-2">
          {workloads.filter((w) => EXAMPLES[w.id]).slice(0, 3).map((w) => (
            <button
              key={w.id}
              type="button"
              onClick={() => { setText(EXAMPLES[w.id]); setWorkload(w.id); inputRef.current?.focus(); }}
              className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full bg-background/70 px-[13px] text-[13.5px] text-[var(--duet-text2)] outline-none hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
            >
              <WorkloadIcon icon={w.icon} workload={w.id} className="size-3.5" />
              {EXAMPLES[w.id]}
            </button>
          ))}
        </div>
      )}
      <OutputIllustrations />
    </section>
  );
}

/** Decorative output cards along the bottom of the hero (code diff, mockup, report, video). */
function OutputIllustrations() {
  const card = "h-[122px] w-[176px] flex-none overflow-hidden rounded-[14px] border border-line bg-background p-2.5 shadow-[0_10px_30px_-14px_rgba(60,40,120,.25)]";
  const label = "mb-1.5 text-[9.5px] font-[650] uppercase tracking-[.06em] text-faint";
  const line = "my-[3px] flex h-[9px] items-center rounded-[2px] pl-[3px] font-mono text-[7px] font-semibold leading-none";
  return (
    <div className="pointer-events-none absolute -bottom-[34px] left-5 right-5 flex justify-start gap-[22px] sm:left-12 sm:right-12" aria-hidden="true">
      <div className={`${card} -rotate-3 translate-y-1.5`}>
        <div className={label}>Code diff</div>
        <div className={`${line} bg-tag text-faint`}>42 export function share</div>
        <div className={`${line} bg-status-bad-bg text-status-bad`}>− const img = null</div>
        <div className={`${line} bg-status-ok-bg text-status-ok`}>+ const img = await render(</div>
        <div className={`${line} bg-status-ok-bg text-status-ok`}>+   grid, {"{"} scale: 2 {"}"})</div>
        <div className={`${line} bg-tag text-faint`}>46 return img</div>
      </div>
      <div className={`${card} rotate-2`}>
        <div className={label}>Mockup</div>
        <div className="flex h-20 gap-1.5">
          <div className="w-4 rounded bg-rail" />
          <div className="w-[38px] rounded bg-tag p-1">
            <div className="mb-1 h-[5px] rounded-sm bg-line2" />
            <div className="mb-1 h-[5px] rounded-sm bg-line" />
            <div className="h-[5px] rounded-sm bg-line" />
          </div>
          <div className="flex flex-1 flex-col gap-[5px]">
            <div className="h-[30px] rounded-[5px] bg-hero" />
            <div className="flex flex-1 gap-1">
              <div className="flex-1 rounded bg-peach" />
              <div className="flex-1 rounded bg-peach" />
              <div className="flex-1 rounded bg-status-unread-bg" />
            </div>
          </div>
        </div>
      </div>
      <div className={`${card} hidden -rotate-[1.5deg] translate-y-2.5 sm:block`}>
        <div className={label}>Weekly report</div>
        <div className="flex h-[70px] items-end gap-1">
          {[40, 46, 44, 52, 48, 70, 82, 78].map((h, i) => (
            <i key={i} className={`flex-1 rounded-[2px] ${i < 5 ? "bg-chart-1" : "bg-brand"}`} style={{ height: `${h}%` }} />
          ))}
        </div>
      </div>
      <div className={`${card} relative hidden rotate-3 translate-y-0.5 p-0 xl:block`}>
        <div className="absolute inset-0 bg-[linear-gradient(180deg,#8fd0e6_0%,#3d8fb3_55%,#1d5f80_100%)]" />
        <div className="absolute left-3 top-3 font-serif text-[11px] font-semibold leading-tight text-white [text-shadow:0_1px_4px_rgba(0,0,0,.3)]">Title<br />screen</div>
        <div className="absolute inset-0 grid place-items-center">
          <div className="grid size-[30px] place-items-center rounded-full bg-white/90 text-[#1d5f80]">▶</div>
        </div>
      </div>
    </div>
  );
}
