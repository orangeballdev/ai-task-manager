// The provider health page (/settings/ai/health), which replaced the header's provider health
// modal: the view model (src/lib/provider-health-view.ts), the page body rendered to HTML with
// react-dom/server in each state (data, empty, error, loading, rate-limited, checks off), the
// former entry points now linking to the page, and the modal fix (overlays portal to <body>).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProviderHealthStatus } from "@/lib/health-check";
import {
  PROVIDER_HEALTH_HREF,
  buildHealthRows,
  healthSummary,
  rowHealth,
  type ProviderHealthPayload,
  type ProviderListEntry,
} from "@/lib/provider-health-view";
import { ProviderHealthView } from "@/components/provider-health/ProviderHealthView";
import { YOU_MENU_HEALTH_HREF, youMenuEntries } from "@/lib/you-menu";
import ProviderHealthPage from "@/app/settings/ai/health/page";
import { findSettingsPage } from "@/app/settings/settings-sections";
import { buildPaletteItems } from "@/lib/shell";

const root = path.resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const NOW = new Date("2026-12-21T12:00:00.000Z");
const iso = (msFromNow: number) => new Date(NOW.getTime() + msFromNow).toISOString();

const status = (over: Partial<ProviderHealthStatus> = {}): ProviderHealthStatus => ({
  providerId: "p1",
  providerName: "Claude Max (Joe)",
  providerType: "cli",
  isEnabled: true,
  authStatus: "ok",
  livenessStatus: "ok",
  healthy: true,
  checkedAt: iso(-10 * 60_000),
  usageMetrics: {
    five_hour: { utilization: 42, resets_at: iso(2 * 3600_000) },
    seven_day: { utilization: 71, resets_at: iso(3 * 86_400_000) },
  },
  usageMetricsAt: iso(-60_000),
  ...over,
});

const provider = (over: Partial<ProviderListEntry> = {}): ProviderListEntry => ({
  id: "p1",
  name: "Claude Max (Joe)",
  type: "cli",
  isDefault: true,
  isEnabled: true,
  model: null,
  baseUrl: null,
  tierModels: null,
  throttledUntil: null,
  authFailedAt: null,
  ...over,
});

const payload = (over: Partial<ProviderHealthPayload> = {}): ProviderHealthPayload => ({
  enabled: true,
  intervalMinutes: 60,
  model: "",
  cache: { checkedAt: iso(-10 * 60_000), results: [status()] },
  localUsage: {},
  recentFailures: {},
  ...over,
});

// --- View model ------------------------------------------------------------------------

test("rows merge the provider list with the health cache, default and enabled first", () => {
  const rows = buildHealthRows(
    [
      provider({ id: "off", name: "Old key", type: "api", isDefault: false, isEnabled: false }),
      provider({ id: "codex", name: "Codex", type: "codex-cli", isDefault: false }),
      provider(),
    ],
    payload({ cache: { checkedAt: iso(0), results: [status(), status({ providerId: "gone", providerName: "Deleted conn" })] } }),
    NOW,
  );
  assert.deepEqual(rows.map((r) => r.id), ["p1", "codex", "gone", "off"]);
  assert.equal(rows[0].isDefault, true);
  assert.equal(rows[0].status?.providerId, "p1");
  assert.equal(rows.find((r) => r.id === "codex")!.status, null, "not covered by the check yet");
  assert.equal(rowHealth(rows.find((r) => r.id === "codex")!).label, "Not checked");
  // A stock subscription gets the built-in fast / balanced / strong suggestion.
  assert.equal(rows[0].tierSource, "built-in");
  assert.ok(rows[0].tiers.every((t) => t.model), "every tier mapped");
});

test("a saved tier mapping wins; a throttle in the future marks the row rate-limited", () => {
  const [row] = buildHealthRows(
    [provider({ tierModels: { fast: "claude-haiku-x", strong: "claude-opus-x" }, throttledUntil: iso(45 * 60_000) })],
    payload(),
    NOW,
  );
  assert.equal(row.tierSource, "connection");
  assert.deepEqual(row.tiers, [
    { tier: "fast", model: "claude-haiku-x" },
    { tier: "balanced", model: null },
    { tier: "strong", model: "claude-opus-x" },
  ]);
  assert.equal(row.rateLimitedUntil, iso(45 * 60_000));
  assert.deepEqual(rowHealth(row), { tone: "warn", label: "Rate-limited" });

  const [past] = buildHealthRows([provider({ throttledUntil: iso(-60_000) })], payload(), NOW);
  assert.equal(past.rateLimitedUntil, null, "an expired throttle is not shown");
});

test("recent errors combine check failures and failed tasks, newest first", () => {
  const [row] = buildHealthRows(
    [provider()],
    payload({
      cache: { checkedAt: iso(0), results: [status({ healthy: false, authStatus: "error", authError: "Credentials have expired", checkedAt: iso(-5 * 60_000) })] },
      recentFailures: {
        p1: [
          { taskId: "t1", title: "Fix checkout", status: "failed", at: iso(-60_000) },
          { taskId: "t2", title: "Nightly report", status: "timedout", at: iso(-86_400_000) },
        ],
      },
    }),
    NOW,
  );
  assert.deepEqual(row.errors.map((e) => e.label), ["Task failed", "Authentication", "Task timed out"]);
  assert.equal(row.errors[0].href, "/tasks/t1");
});

test("the summary ignores disabled providers and treats running out of tokens as amber", () => {
  assert.equal(healthSummary([]).tone, "unknown");
  assert.equal(healthSummary([status()]).tone, "ok");
  assert.equal(healthSummary([status(), status({ providerId: "x", healthy: false, isEnabled: false })]).tone, "ok");
  assert.equal(healthSummary([status({ healthy: false, usageExhausted: true })]).tone, "warn");
  const bad = healthSummary([status({ healthy: false }), status({ providerId: "b", healthy: false })]);
  assert.equal(bad.tone, "bad");
  assert.equal(bad.title, "2 providers unhealthy");
});

// --- The page --------------------------------------------------------------------------

test("the route exists under Settings and starts loading inside the settings layout", () => {
  assert.ok(existsSync(path.join(root, "src/app/settings/ai/health/page.tsx")));
  assert.equal(PROVIDER_HEALTH_HREF, "/settings/ai/health");
  // Its own sidebar entry and page header, not AI Providers'.
  assert.equal(findSettingsPage("/settings/ai/health")?.label, "Provider Health");
  assert.equal(findSettingsPage("/settings/ai")?.label, "AI Providers");
  const html = renderToStaticMarkup(<ProviderHealthPage />);
  assert.match(html, /data-testid="provider-health-page"/);
  assert.match(html, /aria-busy="true"/);
});

test("the page renders each connection's health, usage, models, errors and actions", () => {
  const rows = buildHealthRows(
    [provider({ model: "claude-sonnet-x" }), provider({ id: "k", name: "Team API key", type: "api", isDefault: false, isEnabled: false })],
    payload({
      localUsage: { p1: { fiveHour: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0, estimatedCost: 0.42, tasks: 2 }, sevenDay: null } },
      recentFailures: { p1: [{ taskId: "t9", title: "Broken build", status: "failed", at: iso(-3600_000) }] },
    }),
    NOW,
  );
  const html = renderToStaticMarkup(
    <ProviderHealthView state="ready" rows={rows} checksEnabled checkedAt={iso(-600_000)} intervalMinutes={60} now={NOW} />,
  );
  assert.equal(html.split('data-testid="provider-health-card"').length - 1, 2);
  for (const text of ["Claude Max (Joe)", "Team API key", "Claude subscription", "Anthropic API", "Default", "Enabled", "Disabled", "Healthy", "Not checked", "Auth OK", "Liveness OK", "5-hour window", "7-day window", "Used by tasks here", "claude-sonnet-x", "Fast", "Balanced", "Strong", "Broken build", "Task failed", "Show available models", "All providers healthy", "Check now", "Refresh", "runs every 60 min"]) {
    assert.ok(html.includes(text), `shows ${text}`);
  }
  assert.match(html, /aria-valuenow="42"/);
  assert.match(html, /<details(?![^>]*\bopen\b)[^>]*data-testid="provider-usage"/, "usage starts collapsed");
  assert.match(html, /href="\/tasks\/t9"/);
  assert.match(html, /href="\/settings\/ai#provider-p1"/, "links to the provider's settings");
  assert.match(html, /<time datetime="/i);
  // Theme tokens, wraps instead of overflowing, no fixed overlay.
  assert.doesNotMatch(html, /#[0-9a-fA-F]{6}\b/);
  assert.doesNotMatch(html, /fixed inset-0/);
  assert.doesNotMatch(html, /\bw-screen\b|100vw|min-w-\[/);
});

test("rate-limited and out-of-tokens connections say so, with when it lifts", () => {
  const rows = buildHealthRows(
    [provider({ throttledUntil: iso(30 * 60_000) }), provider({ id: "p2", name: "Second sub", isDefault: false })],
    payload({
      cache: {
        checkedAt: iso(0),
        results: [
          status(),
          status({
            providerId: "p2",
            providerName: "Second sub",
            healthy: false,
            usageExhausted: true,
            livenessStatus: "skipped",
            livenessSkipReason: "Usage limit reached",
            usageMetrics: { five_hour: { utilization: 100, resets_at: iso(90 * 60_000) }, seven_day: { utilization: 60, resets_at: iso(86_400_000 * 2) } },
          }),
        ],
      },
    }),
    NOW,
  );
  const html = renderToStaticMarkup(<ProviderHealthView state="ready" rows={rows} checksEnabled now={NOW} />);
  assert.match(html, /Rate-limited right now/);
  assert.match(html, /lifts in 30m/);
  assert.match(html, /1 rate-limited/);
  assert.match(html, /Out of tokens/);
  assert.match(html, /Usage limit reached — resets in 1.5h/);
});

test("empty, error, loading and checks-off states", () => {
  const empty = renderToStaticMarkup(<ProviderHealthView state="ready" rows={[]} checksEnabled />);
  assert.match(empty, /No AI provider connections yet/);
  assert.match(empty, /href="\/settings\/ai#ai-providers"/);

  const error = renderToStaticMarkup(<ProviderHealthView state="error" error="/api/providers/health answered 500" rows={[]} checksEnabled />);
  assert.match(error, /role="alert"/);
  assert.match(error, /Couldn&#x27;t load provider health/);
  assert.match(error, /answered 500/);
  assert.match(error, /Try again/);

  const loading = renderToStaticMarkup(<ProviderHealthView state="loading" rows={[]} checksEnabled />);
  assert.match(loading, /aria-busy="true"/);
  assert.doesNotMatch(loading, /provider-health-card/);

  const off = renderToStaticMarkup(<ProviderHealthView state="ready" rows={buildHealthRows([provider()], payload({ enabled: false }), NOW)} checksEnabled={false} />);
  assert.match(off, /Periodic health checks are off/);
  assert.doesNotMatch(off, /Check now/);
});

// --- Entry points ----------------------------------------------------------------------

test("the You menu's Provider health item links to the page in every state (no modal)", () => {
  assert.equal(YOU_MENU_HEALTH_HREF, PROVIDER_HEALTH_HREF);
  const cases: [ProviderHealthStatus[], string][] = [
    [[], "unknown"],
    [[status()], "ok"],
    [[status({ healthy: false, usageExhausted: true })], "warn"],
    [[status({ healthy: false })], "bad"],
  ];
  for (const [results, tone] of cases) {
    const { tone: t, title } = healthSummary(results);
    const item = youMenuEntries({ authEnabled: false, user: null, health: { tone: t, title }, docsUrl: "d" }).find((e) => e.kind === "item" && e.id === "provider-health");
    assert.ok(item && item.kind === "item");
    assert.equal(item.href, PROVIDER_HEALTH_HREF, tone);
    assert.equal(item.tone, tone);
    assert.equal(item.action, undefined);
  }
});

test("every former way into the modal now links to the page, and the modal is gone", () => {
  assert.ok(!existsSync(path.join(root, "src/components/HealthIndicator.tsx")), "modal component removed");
  const layout = read("src/app/layout.tsx");
  assert.doesNotMatch(layout, /HealthIndicator|ProviderHealthLink/);
  assert.match(read("src/components/shell/AppShell.tsx"), /useProviderHealth\(\)/);
  // Settings → AI Providers: the providers card, the Health Checks card and the "sign-in failing" badge.
  const ai = read("src/app/settings/ai/page.tsx");
  assert.ok((ai.match(/href=\{PROVIDER_HEALTH_HREF\}/g) ?? []).length >= 3);
  // The low-usage warning email's button and the ⌘K palette.
  assert.match(read("src/lib/notifications.ts"), /\/settings\/ai\/health`/);
  const items = buildPaletteItems({ needsYouCount: 0, recent: [], workloads: [], taskBoardEnabled: true, docsUrl: "/docs" });
  assert.equal(items.find((i) => i.id === "provider-health")?.href, PROVIDER_HEALTH_HREF);
});

// --- Modals ----------------------------------------------------------------------------

test("hand-rolled modals render into <body>, so the shell header's backdrop-filter can't trap them", () => {
  // Why: `position: fixed` resolves against the nearest ancestor with a filter / transform.
  assert.match(read("src/components/shell/PageHeader.tsx"), /backdrop-blur/);
  for (const file of [
    "src/components/AboutModal.tsx",
    "src/components/KeyboardShortcuts.tsx",
    "src/components/PreviewPromptModal.tsx",
    "src/components/PromptBuilderModal.tsx",
    "src/components/BulkRunNowModal.tsx",
    "src/components/BulkEditScheduledModal.tsx",
  ]) {
    const src = read(file);
    assert.match(src, /<BodyPortal>[\s\S]*fixed inset-0[\s\S]*<\/BodyPortal>/, file);
  }
  const dialog = read("src/components/ui/dialog.tsx");
  assert.match(dialog, /<DialogPortal>/);
  assert.match(dialog, /max-h-\[calc\(100dvh-2rem\)\] overflow-y-auto/, "tall dialogs scroll inside instead of running off screen");
  assert.match(dialog, /w-\[calc\(100%-2rem\)\]/, "a margin on phones");
});
