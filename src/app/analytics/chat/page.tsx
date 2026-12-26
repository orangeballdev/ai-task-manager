import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { prisma } from "@/lib/db";
import { buildChatAnalytics, type ChatUsageRow } from "@/lib/chat-telemetry";
import { parseCustomPricing, type CustomPricing } from "@/lib/custom-pricing";
import { AnalyticsTabs } from "../AnalyticsTabs";
import { GatewayCostChart, GatewayTokensChart } from "../gateway/GatewayCharts";
import { ChatActivityChart } from "./ChatCharts";
import { EmptyValue } from "@/components/EmptyValue";

// "Chat" analytics tab: usage of the in-app assistant chat (/chat), recorded as
// LlmGatewayUsage rows with source "chat" (src/lib/chat-telemetry.ts) — tokens and cost,
// conversations and messages, tool calls, confirmation cards, errors and latency.
// Aggregation is the pure buildChatAnalytics().
export const dynamic = "force-dynamic";

type RangeKey = "24h" | "7d" | "30d" | "90d" | "all";

const RANGE_OPTIONS: { key: RangeKey; label: string; ms: number | null }[] = [
  { key: "24h", label: "24h", ms: 24 * 3_600_000 },
  { key: "7d", label: "7d", ms: 7 * 86_400_000 },
  { key: "30d", label: "30d", ms: 30 * 86_400_000 },
  { key: "90d", label: "90d", ms: 90 * 86_400_000 },
  { key: "all", label: "All", ms: null },
];

const ROW_SELECT = {
  createdAt: true, kind: true, providerId: true, providerName: true, providerType: true, model: true,
  inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheCreationTokens: true, estimatedCost: true,
  errorType: true, durationMs: true, userId: true, conversationId: true, turnId: true, turnKind: true,
  toolName: true, outcome: true, messageCount: true, timeToFirstTokenMs: true,
} as const;

function fmtTokens(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function fmtCost(n: number) {
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(5)}`;
  if (n < 1) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtDuration(ms: number | null) {
  if (ms == null) return "n/a";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

function fmtPct(r: number | null) {
  return r == null ? "n/a" : `${(r * 100).toFixed(r > 0 && r < 0.1 ? 1 : 0)}%`;
}

function statCard(label: string, value: React.ReactNode, sub?: string) {
  return (
    <Card key={label}>
      <CardContent className="pt-5 pb-4">
        <p className="text-xs text-muted-foreground uppercase tracking-wide mb-1">{label}</p>
        <p className="text-2xl font-bold tabular-nums">{value}</p>
        {sub && <p className="text-xs text-muted-foreground mt-0.5">{sub}</p>}
      </CardContent>
    </Card>
  );
}

const th = "text-right px-4 py-2 text-xs font-medium text-muted-foreground uppercase tracking-wide";
const thLeft = "text-left px-4 py-2 text-xs font-medium text-muted-foreground uppercase tracking-wide";
const td = "px-4 py-2.5 text-right tabular-nums text-muted-foreground";
const empty = (text: string) => <p className="text-sm text-muted-foreground py-6 text-center">{text}</p>;

export default async function ChatAnalyticsPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  const params = await searchParams;
  const range: RangeKey = RANGE_OPTIONS.some((r) => r.key === params.range) ? (params.range as RangeKey) : "30d";
  const now = new Date();
  const rangeMs = RANGE_OPTIONS.find((r) => r.key === range)!.ms;
  const cutoff = rangeMs != null ? new Date(now.getTime() - rangeMs) : null;

  const rows = (await prisma.llmGatewayUsage.findMany({
    where: { source: "chat", ...(cutoff ? { createdAt: { gte: cutoff } } : {}) },
    select: ROW_SELECT,
    orderBy: { createdAt: "asc" },
  })) as ChatUsageRow[];

  // Connections' custom per-model prices, for the subscription-CLI estimates.
  const pricingByProvider = new Map<string, CustomPricing>();
  for (const p of await prisma.aIProvider.findMany({ where: { customPricing: { not: null } }, select: { id: true, customPricing: true } })) {
    const pricing = parseCustomPricing(p.customPricing);
    if (pricing) pricingByProvider.set(p.id, pricing);
  }
  const userIds = [...new Set(rows.map((r) => r.userId).filter((id): id is string => !!id))];
  const userNames = new Map<string, string>();
  if (userIds.length) {
    for (const u of await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } })) {
      userNames.set(u.id, u.name?.trim() || u.email);
    }
  }

  const a = buildChatAnalytics(rows, now, pricingByProvider, userNames);
  const t = a.totals;
  const rangeLabel = range === "all" ? "all time" : `last ${range}`;
  const hasCache = t.cacheReadTokens > 0 || t.cacheCreationTokens > 0;
  const overviewRange = range === "24h" ? undefined : range;

  return (
    <div className="w-full flex flex-col gap-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <Link href="/tasks" className="text-sm text-muted-foreground hover:text-foreground block mb-2">← Tasks</Link>
          <h1 className="text-2xl font-bold">Analytics</h1>
          <p className="text-muted-foreground text-sm mt-1">
            Usage of the in-app assistant <Link href="/chat" className="text-primary hover:underline">chat</Link>, tagged{" "}
            <span className="font-medium text-foreground">chat</span>, kept apart from task runs and the API proxy. Only counts,
            names and outcomes are recorded, never message content.
          </p>
        </div>
        <div className="flex items-center gap-1 bg-muted rounded-lg p-1 shrink-0 mt-6">
          {RANGE_OPTIONS.map((opt) => (
            <Link
              key={opt.key}
              href={`/analytics/chat?range=${opt.key}`}
              className={`px-3 py-1 text-sm rounded-md transition-colors font-medium ${
                range === opt.key ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {opt.label}
            </Link>
          ))}
        </div>
      </div>

      <AnalyticsTabs active="chat" range={overviewRange} />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {statCard("Conversations", String(t.conversations), `${t.messages} message${t.messages === 1 ? "" : "s"} · ${rangeLabel}`)}
        {statCard(
          "Tokens",
          fmtTokens(t.tokens),
          `${fmtTokens(t.inputTokens)} in · ${fmtTokens(t.outputTokens)} out${hasCache ? ` · ${fmtTokens(t.cacheReadTokens)} cache read · ${fmtTokens(t.cacheCreationTokens)} cache write` : ""}`,
        )}
        {statCard(
          "Est. Cost",
          t.estimatedCost > 0 ? fmtCost(t.estimatedCost) : <EmptyValue />,
          t.estimatedCost > 0
            ? `${fmtCost(t.billedCost)} billed · ${fmtCost(t.subscriptionEquivalentCost)} subscription at API prices`
            : `${t.modelCalls} model call${t.modelCalls === 1 ? "" : "s"}, none priced`,
        )}
        {statCard("Error Rate", t.errorRate != null ? fmtPct(t.errorRate) : <EmptyValue />, `${t.turnErrors} of ${t.turns} turn${t.turns === 1 ? "" : "s"} failed · ${t.modelCallErrors} failed model call${t.modelCallErrors === 1 ? "" : "s"}`)}
        {statCard("Time to First Token", t.avgTimeToFirstTokenMs != null ? fmtDuration(t.avgTimeToFirstTokenMs) : <EmptyValue />, `avg · p95 ${fmtDuration(t.p95TimeToFirstTokenMs)}`)}
        {statCard("Turn Duration", t.avgTurnDurationMs != null ? fmtDuration(t.avgTurnDurationMs) : <EmptyValue />, `avg · p95 ${fmtDuration(t.p95TurnDurationMs)} · model call avg ${fmtDuration(t.avgModelDurationMs)}`)}
        {statCard("Tool Calls", String(t.toolCalls), t.toolErrors > 0 ? `${t.toolErrors} failed` : "none failed")}
        {statCard(
          "Confirmations",
          String(t.confirmationsPrepared),
          `${t.confirmationsApproved} approved · ${t.confirmationsRejected} rejected · ${fmtPct(t.approvalRate)} approve rate`,
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Daily Tokens ({rangeLabel})</CardTitle></CardHeader>
          <CardContent className="pt-0">
            <GatewayTokensChart data={a.daily} emptyText="No chat model calls in the selected range." />
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Daily Estimated Cost ({rangeLabel})</CardTitle></CardHeader>
          <CardContent className="pt-0">
            <GatewayCostChart data={a.daily} emptyText="No priced chat usage in the selected range." />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Daily Activity ({rangeLabel})</CardTitle>
          <p className="text-xs text-muted-foreground">Conversations active, messages sent and tool calls made per day.</p>
        </CardHeader>
        <CardContent className="pt-0">
          <ChatActivityChart data={a.activity} emptyText="No chat activity in the selected range." />
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Tool Calls by Tool</CardTitle></CardHeader>
          <CardContent className="pt-0 px-0">
            {a.byTool.length === 0 ? empty("No tool calls in the selected range.") : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className={thLeft}>Tool</th>
                      <th className={th}>Calls</th>
                      <th className={th}>Errors</th>
                      <th className={th}>Avg</th>
                      <th className={th}>Approved / Rejected</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.byTool.map((r) => (
                      <tr key={r.toolName} className="border-b border-border/50 hover:bg-muted/30">
                        <td className="px-4 py-2.5 font-mono text-xs text-foreground">{r.toolName}</td>
                        <td className={td}>{r.calls}</td>
                        <td className={`px-4 py-2.5 text-right tabular-nums ${r.errors > 0 ? "text-red-400" : "text-muted-foreground"}`}>{r.errors}</td>
                        <td className={td}>{r.avgDurationMs != null ? fmtDuration(r.avgDurationMs) : <EmptyValue />}</td>
                        <td className={td}>
                          {r.prepared > 0 ? (
                            <>
                              {r.approved} / {r.rejected}
                              <span className="block text-[10px]">{r.prepared} prepared · {fmtPct(r.approvalRate)} approved</span>
                            </>
                          ) : <EmptyValue />}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">By Provider & Model</CardTitle></CardHeader>
          <CardContent className="pt-0 px-0">
            {a.byModel.length === 0 ? empty("No chat model calls in the selected range.") : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className={thLeft}>Model</th>
                      <th className={th}>Calls</th>
                      <th className={th}>Tokens</th>
                      <th className={th}>Est. Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.byModel.map((m) => (
                      <tr key={`${m.model}-${m.providerName}`} className="border-b border-border/50 hover:bg-muted/30">
                        <td className="px-4 py-2.5">
                          <p className="font-medium text-foreground">{m.model}</p>
                          <p className="text-xs text-muted-foreground">{m.providerName}</p>
                        </td>
                        <td className={td}>{m.requests}{m.errors > 0 && <span className="text-red-400"> ({m.errors} failed)</span>}</td>
                        <td className={td}>{fmtTokens(m.tokens)}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">
                          {m.cost > 0 ? fmtCost(m.cost) : <EmptyValue />}
                          {m.atApiPricing && m.cost > 0 && <span className="block text-[10px] text-muted-foreground">at API prices</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">By User</CardTitle></CardHeader>
          <CardContent className="pt-0 px-0">
            {a.byUser.length === 0 ? empty("No chat usage in the selected range.") : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className={thLeft}>User</th>
                      <th className={th}>Conversations</th>
                      <th className={th}>Messages</th>
                      <th className={th}>Tokens</th>
                      <th className={th}>Est. Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.byUser.map((u) => (
                      <tr key={u.userId ?? "signed-out"} className="border-b border-border/50 hover:bg-muted/30">
                        <td className="px-4 py-2.5 font-medium text-foreground">{u.name}</td>
                        <td className={td}>{u.conversations}</td>
                        <td className={td}>{u.messages}</td>
                        <td className={td}>{fmtTokens(u.tokens)}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">{u.cost > 0 ? fmtCost(u.cost) : <EmptyValue />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Errors by Type</CardTitle></CardHeader>
          <CardContent className="pt-0 px-0">
            {a.errorsByType.length === 0 ? empty("No failed turns in the selected range.") : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className={thLeft}>Error type</th>
                      <th className={th}>Turns</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.errorsByType.map((e) => (
                      <tr key={e.errorType} className="border-b border-border/50 hover:bg-muted/30">
                        <td className="px-4 py-2.5 font-mono text-xs text-foreground">{e.errorType}</td>
                        <td className={td}>{e.count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
