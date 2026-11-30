"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { CopyButton } from "@/components/CopyButton";
import type { SetupStep } from "@/lib/capabilities";
import { parseAutoApprove, TOOL_REQUEST_AUTO_APPROVE_SETTING } from "@/lib/tool-request-approval";
import { PluginComponents, isComponentBusy, isComponentPresent, type ComponentView } from "./PluginComponents";
import {
  Boxes,
  ChevronDown,
  ChevronRight,
  Clapperboard,
  CheckCircle2,
  Code2,
  Cpu,
  Palette,
  Sparkles,
  XCircle,
  type LucideIcon,
} from "lucide-react";

const POLL_MS = 15_000;
/** While a worker is downloading something, so progress moves. */
const BUSY_POLL_MS = 3_000;

// Plugin `icon` is a lucide-react component name (data, not JSX — see src/plugins/types.ts).
// Only the names used by shipped plugins need to resolve; Boxes is a safe fallback.
const ICONS: Record<string, LucideIcon> = {
  Code2,
  Sparkles,
  Palette,
  Clapperboard,
};

function PluginIcon({ name, className }: { name: string; className?: string }) {
  const Icon = ICONS[name] ?? Boxes;
  return <Icon className={className} />;
}

type DeploymentKind = "compose" | "helm" | "bare-metal";

type Readiness =
  | { state: "disabled" }
  | { state: "ready"; workers: number }
  | { state: "no-worker" }
  | { state: "missing"; missing: string[] };

interface PluginRow {
  id: string;
  label: string;
  icon: string;
  description: string;
  version: string;
  core: boolean;
  defaultEnabled: boolean;
  enabled: boolean;
  requires: string[];
  requiresLabels: string[];
  components: ComponentView[];
  toolsReady: boolean;
  starterTeams: string[];
  readiness: Readiness;
  readinessLabel: string;
  ready: boolean;
  instructions: Record<DeploymentKind, SetupStep[]>;
}

interface WorkerRow {
  id: string;
  hostname: string;
  imageTag: string | null;
  version: string | null;
  capabilities: string[];
  components: Record<string, { state: string }>;
  lastSeenAt: string;
  live: boolean;
}

interface WorkloadsResponse {
  deployment: DeploymentKind;
  showPicker: boolean;
  plugins: PluginRow[];
  workers: WorkerRow[];
}

/** Renders `inline code` spans in a setup step's text or note. */
function InlineCode({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`)/).map((part, i) =>
        part.startsWith("`") && part.endsWith("`") && part.length > 1
          ? <code key={i} className="bg-muted rounded px-1 font-mono text-[0.85em]">{part.slice(1, -1)}</code>
          : part,
      )}
    </>
  );
}

function SetupSteps({ steps }: { steps: SetupStep[] }) {
  return (
    <ol className="flex flex-col gap-3">
      {steps.map((step, i) => (
        <li key={i} className="flex gap-3">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium tabular-nums">
            {i + 1}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <p className="text-sm"><InlineCode text={step.text} /></p>
            {step.commands.map((c, j) => (
              <div key={j} className="flex flex-col gap-0.5">
                {c.label && <span className="text-[11px] text-muted-foreground">{c.label}</span>}
                <div className="flex items-center gap-1 rounded-md bg-muted pl-2.5 pr-1 py-1">
                  <code className="min-w-0 flex-1 overflow-x-auto whitespace-pre font-mono text-xs">{c.command}</code>
                  <CopyButton text={c.command} label="Copy command" successMessage="Command copied" />
                </div>
              </div>
            ))}
            {step.note && <p className="text-xs text-muted-foreground"><InlineCode text={step.note} /></p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Manual install steps (package manager) for a bare-metal worker, as an alternative to downloading. */
function ManualSetup({ plugin }: { plugin: PluginRow }) {
  const steps = plugin.instructions["bare-metal"];
  const [open, setOpen] = useState(false);
  if (steps.length === 0) return null;
  return (
    <div className="flex flex-col gap-3">
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground">
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        Or install them yourself with your package manager
      </button>
      {open && (
        <div className="rounded-md border border-border p-3">
          <SetupSteps steps={steps} />
        </div>
      )}
    </div>
  );
}

function ReadinessBadge({ readiness, label }: { readiness: Readiness; label: string }) {
  if (readiness.state === "ready") {
    return (
      <Badge variant="outline" className="text-green-600 border-green-600/30 bg-green-600/10">
        <CheckCircle2 className="size-3" /> {label}
      </Badge>
    );
  }
  if (readiness.state === "disabled") {
    return <Badge variant="outline">{label}</Badge>;
  }
  return (
    <Badge variant="outline" className="text-amber-600 border-amber-600/30 bg-amber-600/10">
      <XCircle className="size-3" /> {label}
    </Badge>
  );
}

function PluginCard({ plugin, deployment, onToggle, onChanged }: {
  plugin: PluginRow;
  deployment: DeploymentKind;
  onToggle: (plugin: PluginRow, enabled: boolean) => void;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const needsSetup = plugin.enabled && !plugin.ready && plugin.requires.length > 0;
  const missingRequired = plugin.components.filter((c) => c.required && !isComponentPresent(c));
  // Can't switch on a plugin no worker can run; download its required tools first.
  const blockEnable = !plugin.core && !plugin.enabled && !plugin.toolsReady;
  const detailsId = `plugin-${plugin.id}-details`;

  return (
    <div className="flex flex-col rounded-md border border-border">
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={detailsId}
          className="flex min-w-0 flex-1 items-center gap-3 text-left"
        >
          {open
            ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
            : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
          <PluginIcon name={plugin.icon} className="size-5 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{plugin.label}</span>
              {plugin.core && <Badge>Core</Badge>}
              <ReadinessBadge readiness={plugin.readiness} label={plugin.readinessLabel} />
            </div>
            {!open && <p className="truncate text-xs text-muted-foreground">{plugin.description}</p>}
          </div>
        </button>
        <Switch
          checked={plugin.enabled}
          disabled={plugin.core || blockEnable}
          title={blockEnable ? `Download ${missingRequired.map((c) => c.label).join(", ") || "its tools"} first` : undefined}
          onCheckedChange={(v) => onToggle(plugin, v)}
          aria-label={`${plugin.enabled ? "Disable" : "Enable"} ${plugin.label}`}
        />
      </div>

      {open && (
        <div id={detailsId} className="flex flex-col gap-3 border-t border-border px-4 py-3 sm:pl-16">
          <p className="text-sm text-muted-foreground">{plugin.description}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Version</dt>
            <dd>v{plugin.version}</dd>
            {plugin.requires.length > 0 && (
              <>
                <dt className="text-muted-foreground">Needs on a worker</dt>
                <dd>{plugin.requiresLabels.join(", ")}</dd>
              </>
            )}
            {plugin.starterTeams.length > 0 && (
              <>
                <dt className="text-muted-foreground">Starter team{plugin.starterTeams.length > 1 ? "s" : ""}</dt>
                <dd>{plugin.starterTeams.join(", ")}</dd>
              </>
            )}
          </dl>
          <p className="text-xs text-muted-foreground">
            {plugin.core
              ? "Core plugins are always on and can't be turned off."
              : "Turning this off hides it from new tasks. Tasks already using it are untouched, and any already queued wait until it's turned back on. Its downloaded tools are kept until you remove them."}
          </p>
          {plugin.components.length > 0 && <PluginComponents components={plugin.components} onChanged={onChanged} />}
          {deployment === "bare-metal" && plugin.requires.length > 0 && !plugin.toolsReady && <ManualSetup plugin={plugin} />}
        </div>
      )}
      {!open && (needsSetup || blockEnable) && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="border-t border-border px-4 py-2 text-left text-xs text-amber-600 hover:underline sm:pl-16"
        >
          {missingRequired.some(isComponentBusy)
            ? `Downloading ${missingRequired.map((c) => c.label).join(", ")}…`
            : `Download ${missingRequired.map((c) => c.label).join(", ") || "its tools"} to use this plugin`}
        </button>
      )}
    </div>
  );
}

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "just now";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function WorkersCard({ workers }: { workers: WorkerRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle id="plugin-workers" className="flex items-center gap-2 text-base scroll-mt-24">
          <Cpu className="size-4 text-muted-foreground" /> Workers
        </CardTitle>
      </CardHeader>
      <CardContent>
        {workers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No worker has reported in yet. Start one with <code className="bg-muted px-1 rounded">npm run worker</code>.
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-border border border-border rounded-md">
            {workers.map((w) => (
              <div key={w.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-3">
                <div className="flex flex-col gap-0.5 min-w-0">
                  <span className="text-sm font-medium truncate flex items-center gap-2">
                    {w.hostname}
                    {w.imageTag && <Badge variant="secondary">{w.imageTag}</Badge>}
                    {w.live ? (
                      <Badge variant="outline" className="text-green-600 border-green-600/30 bg-green-600/10">Live</Badge>
                    ) : (
                      <Badge variant="outline" className="text-muted-foreground">Stale</Badge>
                    )}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {w.capabilities.length > 0 ? w.capabilities.join(", ") : "No extra capabilities"}
                    {w.version ? ` · v${w.version}` : ""}
                  </span>
                </div>
                <span className="text-xs text-muted-foreground shrink-0">Last seen {timeAgo(w.lastSeenAt)}</span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function SummaryTile({ label, value, hint, tone }: {
  label: string;
  value: number;
  hint: string;
  tone?: "warn";
}) {
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-border px-4 py-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className={`text-2xl font-semibold tabular-nums ${tone === "warn" ? "text-amber-600" : ""}`}>{value}</span>
      <span className="text-xs text-muted-foreground">{hint}</span>
    </div>
  );
}

function PluginSection({ id, title, icon: Icon, count, empty, children }: {
  id: string;
  title: string;
  icon: LucideIcon;
  count: number;
  empty: string;
  children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle id={id} className="flex items-center gap-2 text-base scroll-mt-24">
          <Icon className="size-4 text-muted-foreground" /> {title}
          <Badge variant="secondary">{count}</Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {count === 0 ? <p className="text-sm text-muted-foreground">{empty}</p> : children}
      </CardContent>
    </Card>
  );
}

/**
 * "Approve agent tool requests automatically" — when an agent asks for a download (plugin
 * tool, pip/npm package, model file), the worker approves it itself instead of parking the
 * task for a click. See src/lib/tool-request-approval.ts.
 */
function AutoApproveToolsCard() {
  const [value, setValue] = useState<boolean | null>(null);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => setValue(parseAutoApprove(data[TOOL_REQUEST_AUTO_APPROVE_SETTING])))
      .catch(() => setValue(false));
  }, []);

  async function save(next: boolean) {
    const prev = value;
    setValue(next);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: TOOL_REQUEST_AUTO_APPROVE_SETTING, value: next ? "true" : "false" }),
      });
      if (!res.ok) throw new Error();
      toast.success(next ? "Agent tool requests are now approved automatically" : "Agents will ask before downloading tools");
    } catch {
      setValue(prev);
      toast.error("Failed to save setting");
    }
  }

  return (
    <Card>
      <CardContent className="pt-6 flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <span id="auto-approve-tools" className="text-sm font-medium scroll-mt-24">Approve agent tool requests automatically</span>
          <p className="text-xs text-muted-foreground">
            When an agent needs a tool it doesn&apos;t have (a plugin download, a Python or npm package, a model file), download
            it straight away instead of pausing the task for your approval. The task carries on once it&apos;s installed.
            System packages are never installed either way.
          </p>
        </div>
        <Switch
          checked={value ?? false}
          disabled={value === null}
          onCheckedChange={(v) => void save(v)}
          aria-label="Approve agent tool requests automatically"
        />
      </CardContent>
    </Card>
  );
}

export default function PluginsSettingsPage() {
  const [data, setData] = useState<WorkloadsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const prevReady = useRef<Map<string, boolean>>(new Map());

  const load = useCallback(async (isPoll = false) => {
    try {
      const res = await fetch("/api/workloads");
      if (!res.ok) throw new Error("Failed");
      const json = (await res.json()) as WorkloadsResponse;
      if (isPoll) {
        for (const p of json.plugins) {
          const before = prevReady.current.get(p.id);
          if (before === false && p.ready) {
            toast.success(`${p.label} is now ready — a worker has everything it needs.`);
          }
        }
      }
      prevReady.current = new Map(json.plugins.map((p) => [p.id, p.ready]));
      setData(json);
    } catch {
      if (!isPoll) toast.error("Failed to load plugins");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; setState happens after the fetch, not synchronously
    void load(false);
  }, [load]);

  const busy = !!data?.plugins.some((p) => p.components.some(isComponentBusy));
  useEffect(() => {
    const interval = setInterval(() => void load(true), busy ? BUSY_POLL_MS : POLL_MS);
    return () => clearInterval(interval);
  }, [load, busy]);

  async function handleToggle(plugin: PluginRow, enabled: boolean) {
    if (!data) return;
    setData({ ...data, plugins: data.plugins.map((p) => (p.id === plugin.id ? { ...p, enabled } : p)) });
    try {
      const res = await fetch("/api/workloads", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: plugin.id, enabled }),
      });
      const json = await res.json().catch(() => ({})) as { error?: string; seededTeams?: string[] };
      if (!res.ok) throw new Error(json.error || "Failed to update plugin");
      if (enabled && json.seededTeams && json.seededTeams.length > 0) {
        toast.success(`${plugin.label} enabled — seeded team${json.seededTeams.length > 1 ? "s" : ""}: ${json.seededTeams.join(", ")}`);
      } else if (enabled) {
        toast.success(`${plugin.label} enabled`);
      } else {
        toast.success(`${plugin.label} disabled — new tasks won't offer it. Existing and queued tasks are unaffected.`);
      }
      await load(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update plugin");
      await load(false);
    }
  }

  const plugins = data?.plugins ?? [];
  // Core plugins first, then in registry order — not by on/off, so a card doesn't jump when toggled.
  const sortedPlugins = [...plugins].sort((a, b) => Number(b.core) - Number(a.core));
  const enabledPlugins = plugins.filter((p) => p.enabled);
  const needsSetup = enabledPlugins.filter((p) => !p.ready && p.requires.length > 0);
  const card = (p: PluginRow) => (
    <PluginCard key={p.id} plugin={p} deployment={data!.deployment} onToggle={handleToggle} onChanged={() => void load(true)} />
  );

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="pt-6 flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            Plugins decide what kind of work a task can do. Coding and General are built in and always on; the others
            are optional, and some need tools you download here first (only the ones your work needs). Turning a plugin
            off hides it from new tasks; tasks already using it are untouched, and any already queued wait until it&apos;s
            turned back on.
          </p>
          {loading || !data ? (
            <div className="h-20 bg-muted rounded animate-pulse" />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <SummaryTile label="Available" value={plugins.length} hint="plugins in this version" />
              <SummaryTile label="Enabled" value={enabledPlugins.length} hint="offered on new tasks" />
              <SummaryTile
                label="Needs setup"
                value={needsSetup.length}
                hint={needsSetup.length ? "enabled, but its tools aren't downloaded yet" : "every enabled plugin can run"}
                tone={needsSetup.length ? "warn" : undefined}
              />
            </div>
          )}
        </CardContent>
      </Card>

      {loading || !data ? (
        <Card><CardContent className="pt-6"><div className="h-32 bg-muted rounded animate-pulse" /></CardContent></Card>
      ) : (
        <>
          <PluginSection
            id="plugins-list"
            title="Plugins"
            icon={Boxes}
            count={plugins.length}
            empty="No plugins are available."
          >
            {sortedPlugins.map(card)}
          </PluginSection>
          <AutoApproveToolsCard />
          <WorkersCard workers={data.workers} />
        </>
      )}
    </div>
  );
}
