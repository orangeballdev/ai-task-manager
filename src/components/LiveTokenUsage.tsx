"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { LocalDateTime } from "@/components/LocalDateTime";
import { findPricing, formatCost, formatTokens, isSubscriptionProvider, usageCost } from "@/lib/token-cost";
import type { CustomPricing } from "@/lib/custom-pricing";
import { EmptyValue } from "@/components/EmptyValue";

interface TokenData {
  /** Uncached input tokens; cache reads/writes are separate. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  estimatedCost: number | null;
  status: string;
  provider: string;
  model: string | null;
}

interface LiveTokenUsageProps extends TokenData {
  taskId: string;
  costBudget?: number | null;
  tokenBudget?: number | null;
  /** ISO timestamp from the "Starting task:" log — used to drive the live elapsed-time counter. */
  startedAt?: string | null;
  retryCount?: number;
  /** "Review PR" self-review re-run count — shown as "Revision requested", not "Retry". */
  reviewIterationCount?: number;
  nextRetryAt?: string | null;
  /** The task's provider's custom per-model prices, which beat the built-in table. */
  customPricing?: CustomPricing | null;
}

const subscribeToNothing = () => () => {};
function subscribeToSecondTicks(onTick: () => void) {
  const id = setInterval(onTick, 1000);
  return () => clearInterval(id);
}
const currentSecond = () => Math.floor(Date.now() / 1000);

/** Returns elapsed seconds since startedAt, or null when inactive. */
function useElapsedSeconds(startedAt: string | null | undefined, active: boolean): number | null {
  const origin = active && startedAt ? new Date(startedAt).getTime() : NaN;
  const ticking = !isNaN(origin);
  // A one-second clock, only subscribed while there's something to count.
  // null during SSR/hydration so server and client markup agree.
  const nowSecond = useSyncExternalStore(
    ticking ? subscribeToSecondTicks : subscribeToNothing,
    currentSecond,
    () => null,
  );
  if (!ticking || nowSecond === null) return null;
  return Math.floor(nowSecond - origin / 1000);
}

function formatElapsed(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function LiveTokenUsage({
  taskId,
  inputTokens: initialInput,
  outputTokens: initialOutput,
  cacheReadTokens: initialCacheRead,
  cacheCreationTokens: initialCacheWrite,
  estimatedCost: initialCost,
  status: initialStatus,
  provider,
  model,
  costBudget,
  tokenBudget,
  startedAt,
  retryCount,
  reviewIterationCount,
  nextRetryAt,
  customPricing,
}: LiveTokenUsageProps) {
  const [inputTokens, setInputTokens] = useState(initialInput);
  const [outputTokens, setOutputTokens] = useState(initialOutput);
  const [cacheReadTokens, setCacheReadTokens] = useState(initialCacheRead);
  const [cacheCreationTokens, setCacheCreationTokens] = useState(initialCacheWrite);
  const [estimatedCost, setEstimatedCost] = useState(initialCost);
  const [isRunning, setIsRunning] = useState(initialStatus === "running");
  const elapsedSecs = useElapsedSeconds(startedAt, isRunning);
  const elapsedTime = elapsedSecs !== null ? formatElapsed(elapsedSecs) : null;

  // Tokens/min: only show after ≥ 30 s of data to avoid early noise
  const totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
  const tokensPerMin =
    isRunning && elapsedSecs !== null && elapsedSecs >= 30 && totalTokens > 0
      ? Math.round((totalTokens / elapsedSecs) * 60)
      : null;

  // ETA: estimate seconds remaining based on current consumption rate vs remaining budget.
  // Uses token budget if set, otherwise falls back to cost budget if both rate and cost are known.
  const etaSecs: number | null = (() => {
    if (!isRunning || elapsedSecs === null || elapsedSecs < 30) return null;
    const rate = totalTokens / elapsedSecs; // tokens per second
    if (rate <= 0) return null;
    if (tokenBudget != null && tokenBudget > 0 && totalTokens < tokenBudget) {
      return (tokenBudget - totalTokens) / rate;
    }
    const cost = estimatedCost ?? null;
    if (costBudget != null && costBudget > 0 && cost != null && cost > 0 && cost < costBudget) {
      const costRate = cost / elapsedSecs; // cost per second
      return (costBudget - cost) / costRate;
    }
    return null;
  })();

  useEffect(() => {
    if (!isRunning) return;

    const poll = async () => {
      try {
        const res = await fetch(`/api/tasks/${taskId}`);
        if (!res.ok) return;
        const data = await res.json() as TokenData & { id: string };
        if (data.inputTokens != null) setInputTokens(data.inputTokens);
        if (data.outputTokens != null) setOutputTokens(data.outputTokens);
        if (data.cacheReadTokens != null) setCacheReadTokens(data.cacheReadTokens);
        if (data.cacheCreationTokens != null) setCacheCreationTokens(data.cacheCreationTokens);
        if (data.estimatedCost != null) setEstimatedCost(data.estimatedCost);
        if (data.status !== "running") setIsRunning(false);
      } catch {
        // ignore poll errors
      }
    };

    const interval = setInterval(poll, 5000);
    return () => clearInterval(interval);
  }, [taskId, isRunning]);

  const hasRetryInfo = (retryCount ?? 0) > 0 || (reviewIterationCount ?? 0) > 0 || !!nextRetryAt;

  if (inputTokens == null && outputTokens == null && !elapsedTime && !hasRetryInfo) return null;

  // Subscription CLIs (Claude, Codex) aren't billed per token: their cost is the same usage
  // at API prices. The worker stores it; older tasks without one are priced here.
  const subscription = isSubscriptionProvider(provider);
  const cliCost = subscription && estimatedCost == null
    ? usageCost(model, {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        cacheReadTokens: cacheReadTokens ?? 0,
        cacheCreationTokens: cacheCreationTokens ?? 0,
      }, customPricing)
    : null;
  const cliModelKnown = subscription && model != null && findPricing(model, customPricing) != null;

  return (
    <Card>
      <CardContent className="pt-4">
        <p className="text-base font-semibold mb-3 flex items-center gap-x-2 gap-y-0.5 flex-wrap">
          Metadata
          {isRunning && (
            <span className="inline-flex items-center gap-1 text-sky-400">
              <span className="size-1.5 rounded-full bg-sky-400 animate-pulse" />
              live
            </span>
          )}
          {elapsedTime && (
            <span className="ml-auto font-normal normal-case text-muted-foreground tabular-nums">
              ⏱ {elapsedTime}
            </span>
          )}
          {tokensPerMin !== null && (
            <span className="font-normal normal-case text-muted-foreground tabular-nums" title="Current token throughput">
              · {tokensPerMin.toLocaleString()} tok/min
            </span>
          )}
          {etaSecs !== null && (
            <span
              className="font-normal normal-case text-amber-400 tabular-nums"
              title="Estimated time until budget is reached at current rate"
            >
              · ~{formatElapsed(Math.round(etaSecs))} remaining
            </span>
          )}
        </p>
        {/* Stat boxes: an auto-fit grid, so they reflow from one row to two (or more)
            as the card narrows and widen evenly as it grows, instead of wrapping into a
            ragged line with the cost pushed off to one side. */}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))] gap-2 text-sm">
          {inputTokens != null && <StatBox label="Input" value={formatTokens(inputTokens)} hint={cacheReadTokens || cacheCreationTokens ? "Uncached" : undefined} />}
          {outputTokens != null && <StatBox label="Output" value={formatTokens(outputTokens)} />}
          {!!cacheReadTokens && <StatBox label="Cache read" value={formatTokens(cacheReadTokens)} />}
          {!!cacheCreationTokens && <StatBox label="Cache write" value={formatTokens(cacheCreationTokens)} />}
          {inputTokens != null && outputTokens != null && (
            <StatBox label="Total" value={formatTokens(inputTokens + outputTokens)} />
          )}
          {estimatedCost != null ? (
            <StatBox
              label="Est. cost"
              value={<span className="text-green-400">{subscription ? "~" : ""}{formatCost(estimatedCost)}</span>}
              suffix={costBudget != null ? <span className="text-muted-foreground"> / ${costBudget.toFixed(2)}</span> : null}
              hint={subscription ? "Based on API pricing" : undefined}
            >
              {costBudget != null && (
                <div className="mt-1.5 w-full h-1.5 bg-muted rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${estimatedCost / costBudget > 0.8 ? "bg-orange-400" : "bg-green-400"}`}
                    style={{ width: `${Math.min(100, (estimatedCost / costBudget) * 100).toFixed(1)}%` }}
                  />
                </div>
              )}
            </StatBox>
          ) : subscription && cliCost != null ? (
            <StatBox
              label="Est. cost"
              value={<span className="text-green-400">~{formatCost(cliCost)}</span>}
              hint="Based on API pricing"
            />
          ) : subscription && cliModelKnown === false && model != null ? (
            <StatBox label="Est. cost" value={<span className="text-muted-foreground"><EmptyValue /></span>} hint="Pricing not available" />
          ) : null}
        </div>
        {hasRetryInfo && (
          <div className="flex flex-wrap gap-4 text-sm mt-2 pt-2 border-t border-border">
            {(retryCount ?? 0) > 0 && (
              <p className="text-yellow-500">Retry count: {retryCount}</p>
            )}
            {(reviewIterationCount ?? 0) > 0 && (
              <p className="text-sky-400">Revision requested: {reviewIterationCount}</p>
            )}
            {nextRetryAt && (
              <p className="text-muted-foreground">
                Resumes at <LocalDateTime iso={nextRetryAt} />
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** One metric tile in the Metadata card — shrinks to fit, never overflows its grid cell. */
function StatBox({
  label,
  value,
  suffix,
  hint,
  children,
}: {
  label: string;
  value: ReactNode;
  suffix?: ReactNode;
  hint?: string;
  children?: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-muted/30 px-2.5 py-2">
      <p className="text-[11px] uppercase tracking-wide text-muted-foreground truncate">{label}</p>
      <p className="font-mono font-medium tabular-nums break-words">
        {value}
        {suffix}
      </p>
      {hint && <p className="text-[11px] text-muted-foreground italic leading-tight mt-0.5">{hint}</p>}
      {children}
    </div>
  );
}
