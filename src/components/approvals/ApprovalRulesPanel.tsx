"use client";
// Rules & Permissions: the approval rules for one scope (global or an agent), with add / edit /
// enable / delete, and — on an agent — the global rules that also apply. Used by Settings →
// Rules & Permissions and the agent page's tab (rules aren't set per repository). Rules save
// immediately. Pure rules: src/lib/approval-rules.ts. On the global scope it also shows the
// one-time notice of how old repository rules were converted.
import { CONNECTORS_ENABLED } from "@/lib/connectors/registry";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Info, Pencil, Plus, ShieldCheck, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { confirm } from "@/components/ui/confirm-dialog";
import { APPROVAL_ACTIONS, APPROVAL_ACTION_META, type ApprovalAction, type RuleScope } from "@/lib/approval-rules";
import type { PublicApprovalRule } from "@/lib/approval-rules-store";

const selectClass = "h-9 sm:h-8 touch:h-10 max-w-full rounded-md border border-input bg-transparent px-2 text-sm";

interface Draft {
  id: string | null;
  action: ApprovalAction;
  effect: "require" | "allow";
  branches: string;
  usd: string;
  requireWhenUnknown: boolean;
  secrets: string;
  tools: string;
  note: string;
}

const EMPTY: Draft = { id: null, action: "push_protected_branch", effect: "require", branches: "main, master", usd: "", requireWhenUnknown: false, secrets: "", tools: "", note: "" };

/** One-click starting points for an empty scope. */
const PRESETS: { label: string; body: Record<string, unknown> }[] = [
  { label: "Protect main", body: { action: "push_protected_branch", config: { branches: ["main", "master"] } } },
  { label: "Approve public posts", body: { action: "public_post" } },
  { label: "Approve external messages", body: { action: "external_message" } },
  { label: "Approve tasks over $5", body: { action: "cost_over", config: { usd: 5 } } },
  { label: "Approve secret use", body: { action: "use_secret", config: { secrets: [] } } },
  { label: "Approve external connections", body: { action: "external_tool", config: { tools: [] } } },
];

function listOf(text: string): string[] {
  return text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
}

function draftFrom(rule: PublicApprovalRule): Draft {
  return {
    id: rule.id,
    action: rule.action,
    effect: rule.effect,
    branches: (rule.config.branches ?? []).join(", "),
    usd: rule.config.usd !== undefined ? String(rule.config.usd) : "",
    requireWhenUnknown: !!rule.config.requireWhenUnknown,
    secrets: (rule.config.secrets ?? []).join(", "),
    tools: (rule.config.tools ?? []).join(", "),
    note: rule.note ?? "",
  };
}

function configOf(d: Draft): Record<string, unknown> {
  switch (d.action) {
    case "push_protected_branch":
      return { branches: listOf(d.branches) };
    case "cost_over":
      return { ...(d.usd.trim() ? { usd: Number(d.usd) } : {}), ...(d.effect === "require" && d.requireWhenUnknown ? { requireWhenUnknown: true } : {}) };
    case "use_secret":
      return { secrets: listOf(d.secrets) };
    case "external_tool":
      return { tools: listOf(d.tools) };
    default:
      return {};
  }
}

function EffectWord({ effect }: { effect: "require" | "allow" }) {
  return effect === "require"
    ? <span className="rounded-full bg-status-needs-bg px-2 py-px text-[11px] font-medium text-status-needs">Needs approval</span>
    : <span className="rounded-full bg-muted px-2 py-px text-[11px] font-medium text-muted-foreground">Allowed</span>;
}

/** How old repository rules were converted (shown once, on the global scope, until dismissed). */
function ConversionNotice() {
  const [lines, setLines] = useState<string[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/approval-rules/conversion-notice")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { notice?: { lines: string[] } | null } | null) => { if (!cancelled) setLines(d?.notice?.lines ?? null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  if (!lines || lines.length === 0) return null;
  async function dismiss() {
    setLines(null);
    await fetch("/api/approval-rules/conversion-notice", { method: "DELETE" }).catch(() => {});
  }
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs">
      <div className="flex items-start justify-between gap-2">
        <p className="flex items-start gap-1.5 font-medium text-foreground">
          <Info className="mt-px size-3.5 shrink-0" />
          Repository rules were removed. Each one that asked for approval is now a rule on every agent working in that repository, plus a
          global rule so tasks no agent owns stay protected. Review the global rules below and narrow or delete any that are too broad.
        </p>
        <Button size="icon" variant="ghost" className="size-6 shrink-0" aria-label="Dismiss" onClick={() => void dismiss()}><X className="size-3.5" /></Button>
      </div>
      <ul className="flex flex-col gap-1 pl-5 text-muted-foreground">
        {lines.map((l, i) => <li key={i} className="list-disc">{l}</li>)}
      </ul>
    </div>
  );
}

export function ApprovalRulesPanel({ scope, agentId }: { scope: RuleScope; agentId?: string }) {
  const [rules, setRules] = useState<PublicApprovalRule[] | null>(null);
  const [globalRules, setGlobalRules] = useState<PublicApprovalRule[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);

  const query = scope === "agent" ? `agentId=${encodeURIComponent(agentId ?? "")}` : "scope=global";
  const load = useCallback(async () => {
    const [own, global] = await Promise.all([
      fetch(`/api/approval-rules?${query}`).then((r) => (r.ok ? r.json() : null)),
      scope === "global" ? Promise.resolve(null) : fetch("/api/approval-rules?scope=global").then((r) => (r.ok ? r.json() : null)),
    ]);
    if (own) setRules(own as PublicApprovalRule[]);
    if (global) setGlobalRules(global as PublicApprovalRule[]);
  }, [query, scope]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; it sets state after the fetch
  useEffect(() => { void load(); }, [load]);

  async function call(url: string, method: string, body?: unknown): Promise<boolean> {
    setBusy(true);
    try {
      const res = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(err?.error || "Couldn't save the rule");
        return false;
      }
      await load();
      return true;
    } finally {
      setBusy(false);
    }
  }

  const target = scope === "agent" ? { scope, agentId } : { scope };

  async function save() {
    if (!draft) return;
    const body = { action: draft.action, effect: draft.effect, config: configOf(draft), note: draft.note.trim() || null };
    const ok = draft.id
      ? await call(`/api/approval-rules/${draft.id}`, "PATCH", body)
      : await call("/api/approval-rules", "POST", { ...target, ...body });
    if (ok) {
      toast.success(draft.id ? "Rule updated" : "Rule added");
      setDraft(null);
    }
  }

  async function remove(rule: PublicApprovalRule) {
    if (!(await confirm({ title: "Delete this rule?", description: rule.description, confirmLabel: "Delete", variant: "destructive" }))) return;
    if (await call(`/api/approval-rules/${rule.id}`, "DELETE")) toast.success("Rule deleted");
  }

  const where = scope === "global" ? "every task" : "this agent's tasks";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold"><ShieldCheck className="size-4" /> Approval rules</h3>
        <p className="text-xs text-muted-foreground">
          Risky actions on {where} wait in your <Link href="/inbox" className="underline">Inbox</Link> until you approve them. The most
          specific rule wins: an agent rule beats a global one, so an <em>Allowed</em> rule on an agent exempts its tasks from a
          global <em>Needs approval</em> rule.
        </p>
      </div>

      {scope === "global" && <ConversionNotice />}

      {rules === null ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : rules.length === 0 && !draft ? (
        <div className="flex flex-col gap-2 rounded-md border border-dashed border-border p-3">
          <p className="text-sm text-muted-foreground">No rules here yet. Start from one of these, or add your own:</p>
          <div className="flex flex-wrap gap-2">
            {PRESETS.map((p) => (
              <Button key={p.label} size="sm" variant="outline" disabled={busy} onClick={() => void call("/api/approval-rules", "POST", { ...target, ...p.body })}>
                <Plus className="size-3.5" /> {p.label}
              </Button>
            ))}
          </div>
        </div>
      ) : (
        <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
          {rules.map((r) => (
            <li key={r.id} className={`flex flex-wrap items-center gap-3 px-3 py-2.5 ${r.enabled ? "" : "opacity-60"}`}>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  {r.actionLabel} <EffectWord effect={r.effect} />
                </div>
                <p className="text-xs text-muted-foreground">{r.description.replace(/^[^:]*:\s*/, "")}</p>
              </div>
              <Switch checked={r.enabled} disabled={busy} aria-label={r.enabled ? "Turn rule off" : "Turn rule on"} onCheckedChange={(v) => void call(`/api/approval-rules/${r.id}`, "PATCH", { enabled: v })} />
              <Button size="icon" variant="ghost" aria-label="Edit rule" disabled={busy} onClick={() => setDraft(draftFrom(r))}><Pencil className="size-4" /></Button>
              <Button size="icon" variant="ghost" aria-label="Delete rule" disabled={busy} onClick={() => void remove(r)}><Trash2 className="size-4" /></Button>
            </li>
          ))}
        </ul>
      )}

      {draft ? (
        <div className="flex flex-col gap-3 rounded-md border border-border bg-muted/20 p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="rule-action">Action</Label>
              <select id="rule-action" className={selectClass} value={draft.action} disabled={!!draft.id} onChange={(e) => setDraft({ ...draft, action: e.target.value as ApprovalAction })}>
                {APPROVAL_ACTIONS.map((a) => <option key={a} value={a}>{APPROVAL_ACTION_META[a].label}</option>)}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="rule-effect">Effect</Label>
              <select id="rule-effect" className={selectClass} value={draft.effect} onChange={(e) => setDraft({ ...draft, effect: e.target.value as Draft["effect"] })}>
                <option value="require">Needs approval</option>
                <option value="allow">Allowed without approval (exempts from a broader rule)</option>
              </select>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{APPROVAL_ACTION_META[draft.action].description} If you reject: {APPROVAL_ACTION_META[draft.action].onReject}</p>

          {draft.action === "push_protected_branch" && (
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="rule-branches">Branches</Label>
              <Input id="rule-branches" className="h-9 sm:h-8" value={draft.branches} onChange={(e) => setDraft({ ...draft, branches: e.target.value })} placeholder="main, master, release/*" />
              <p className="text-xs text-muted-foreground">Comma-separated; <code>*</code> matches anything. Tasks that open a pull request aren&apos;t affected, only direct pushes are.</p>
            </div>
          )}
          {draft.action === "cost_over" && (
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="rule-usd">{draft.effect === "require" ? "Ask when the estimate is over ($)" : "Allow up to ($, blank = any cost)"}</Label>
              <Input id="rule-usd" type="number" min={0} step="0.5" className="h-9 w-40 sm:h-8" value={draft.usd} onChange={(e) => setDraft({ ...draft, usd: e.target.value })} />
              <p className="text-xs text-muted-foreground">The estimate is the task&apos;s cost budget when it has one, else the median cost of similar finished tasks (same agent, repository or workload).</p>
              {draft.effect === "require" && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={draft.requireWhenUnknown} onChange={(e) => setDraft({ ...draft, requireWhenUnknown: e.target.checked })} />
                  Also ask when there&apos;s no estimate yet
                </label>
              )}
            </div>
          )}
          {draft.action === "use_secret" && (
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="rule-secrets">Secrets</Label>
              <Input id="rule-secrets" className="h-9 sm:h-8" value={draft.secrets} onChange={(e) => setDraft({ ...draft, secrets: e.target.value })} placeholder={`Blank = any · ${CONNECTORS_ENABLED ? "connector:gmail, " : ""}mcp:*, tool:github-cli, vault:stripe-*`} />
              <p className="text-xs text-muted-foreground">
                {CONNECTORS_ENABLED && <><code>connector:&lt;type&gt;</code> for a connected account, </>}<code>mcp:&lt;server&gt;</code> for an MCP server&apos;s credentials,{" "}
                <code>tool:&lt;id&gt;</code> for an agent tool&apos;s token, <code>vault:&lt;name&gt;</code> for a vault secret. Asked once per task, before it starts.
              </p>
            </div>
          )}
          {draft.action === "external_tool" && (
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="rule-tools">Tools</Label>
              <Input id="rule-tools" className="h-9 sm:h-8" value={draft.tools} onChange={(e) => setDraft({ ...draft, tools: e.target.value })} placeholder="Blank = any · support/*, support/set_ticket_status" />
              <p className="text-xs text-muted-foreground">
                Comma-separated <code>server/tool</code> names from Settings → MCP Servers; <code>*</code> matches anything. Read-only tools are only covered when named exactly.
              </p>
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs" htmlFor="rule-note">Note (optional)</Label>
            <Input id="rule-note" className="h-9 sm:h-8" value={draft.note} maxLength={500} onChange={(e) => setDraft({ ...draft, note: e.target.value })} placeholder="Why this rule exists (shown with every request)" />
          </div>
          <div className="flex gap-2">
            <Button size="sm" disabled={busy} onClick={() => void save()}>{draft.id ? "Save rule" : "Add rule"}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div>
          <Button size="sm" variant="outline" onClick={() => setDraft({ ...EMPTY })}><Plus className="size-3.5" /> Add rule</Button>
        </div>
      )}

      {scope !== "global" && (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Global rules that also apply</h4>
          {globalRules.filter((r) => r.enabled).length === 0 ? (
            <p className="text-xs text-muted-foreground">None. <Link href="/settings/approvals" className="underline">Manage global rules</Link></p>
          ) : (
            <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
              {globalRules.filter((r) => r.enabled).map((r) => <li key={r.id}>• {r.description.replace(/^Global rule:\s*/, "")}</li>)}
              <li><Link href="/settings/approvals" className="underline">Manage global rules</Link></li>
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
