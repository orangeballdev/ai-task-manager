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
  rowProblems,
  usageWindows,
  type ProviderHealthPayload,
  type ProviderHealthRow,
  type ProviderListEntry,
} from "@/lib/provider-health-view";
import { ProviderHealthCard } from "@/components/provider-health/ProviderHealthCard";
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

// --- Collapsed and expanded cards --------------------------------------------------------

/** A card's HTML, split at its details panel: what's always visible, and what the button opens. */
function card(row: ProviderHealthRow, expanded = false) {
  const html = renderToStaticMarkup(<ProviderHealthCard row={row} now={NOW} defaultExpanded={expanded} />);
  const at = html.search(/<div [^>]*data-testid="provider-details"/);
  assert.ok(at > 0, "has a details panel");
  return { html, visible: html.slice(0, at), details: html.slice(at), panelTag: html.slice(at, html.indexOf(">", at) + 1) };
}
const oneRow = (p: Partial<ProviderListEntry> = {}, s: Partial<ProviderHealthStatus> | null = {}, over: Partial<ProviderHealthPayload> = {}) =>
  buildHealthRows([provider(p)], payload({ cache: { checkedAt: iso(0), results: s ? [status(s)] : [] }, ...over }), NOW)[0];

test("a collapsed card shows the name, health and both usage windows with their reset times", () => {
  const { visible, panelTag } = card(oneRow({}, {
    usageMetrics: { five_hour: { utilization: 28, resets_at: iso(3.9 * 3600_000) }, seven_day: { utilization: 80, resets_at: iso(5 * 3600_000) } },
  }));
  assert.match(panelTag, / hidden=""/);
  for (const text of ["Claude Max (Joe)", "Healthy", "5-hour window", "28.0%", "resets in 3.9h", "7-day window", "80.0%", "resets in 5h"]) {
    assert.ok(visible.includes(text), `shows ${text}`);
  }
  // Same colour thresholds as before: green below 60%, amber from 60%, red from 90%.
  const bars = [...visible.matchAll(/class="h-full rounded-full ([\w-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(bars, ["bg-status-ok", "bg-status-needs"]);
  assert.doesNotMatch(visible, /provider-problems/, "no problem, no message");
});

test("everything else is hidden until the card is expanded", () => {
  const row = oneRow(
    { model: "claude-sonnet-x", tierModels: { balanced: "claude-sonnet-x" } },
    { usageNextRefreshAt: iso(2 * 60_000), usageMetrics: { ...status().usageMetrics!, extra_usage: { is_enabled: true } } },
    {
      localUsage: { p1: { fiveHour: null, sevenDay: null } },
      recentFailures: { p1: [{ taskId: "t9", title: "Broken build", status: "failed", at: iso(-3600_000) }] },
    },
  );
  const moved = ["Claude subscription", "Default", "Enabled", "Updated 1 min ago · next update in 2 min", "Usage credits", "Used by tasks here", "Auth OK", "Liveness OK", "Checked ", "claude-sonnet-x", "Balanced", "Show available models", "Broken build", "Provider settings"];
  const closed = card(row);
  assert.match(closed.panelTag, / hidden=""/);
  const open = card(row, true);
  assert.doesNotMatch(open.panelTag, /hidden/);
  for (const text of moved) {
    assert.ok(!closed.visible.includes(text), `${text} is not shown while collapsed`);
    assert.ok(open.details.includes(text), `${text} is in the details`);
  }
  // The windows are always visible, not repeated in the details.
  assert.match(open.visible, /5-hour window[\s\S]*7-day window/);
  assert.doesNotMatch(open.details, /role="meter"/);
});

test("the expand control is a button that names the connection and its panel", () => {
  const closed = card(oneRow());
  const button = closed.visible.match(/<button type="button"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
  assert.match(button, /aria-expanded="false"/);
  assert.match(button, /Claude Max \(Joe\)/);
  assert.match(button, /touch:min-h-11/);
  const panelId = button.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(panelId && closed.panelTag.includes(`id="${panelId}"`));
  assert.match(card(oneRow(), true).visible, /aria-expanded="true"/);
});

test("a problem stays visible while collapsed", () => {
  const cases: [string, ProviderHealthRow, RegExp][] = [
    ["rate-limited", oneRow({ throttledUntil: iso(30 * 60_000) }), /Rate-limited right now — lifts in 30m\./],
    ["signed out", oneRow({}, { authStatus: "missing", livenessStatus: "skipped", healthy: false }), /Not signed in\./],
    ["login rejected", oneRow({}, { authStatus: "error", authError: "expired", healthy: false }), /Authentication failed\./],
    ["a run couldn't sign in", oneRow({ authFailedAt: iso(-60_000) }), /Sign-in failed\./],
    ["failing", oneRow({}, { livenessStatus: "error", livenessError: "boom", healthy: false }), /Liveness check failed\./],
    ["stale usage", oneRow({}, { usageMetricsAt: iso(-2 * 3600_000) }), /Usage figures may be out of date \(from 2 h ago\)\./],
    ["no usage loaded", oneRow({}, { usageMetrics: undefined, usageMetricsAt: undefined, usageRateLimited: true }), /Usage figures couldn&#x27;t be loaded\./],
  ];
  for (const [name, row, message] of cases) {
    const { visible, panelTag } = card(row);
    assert.match(panelTag, / hidden=""/, name);
    assert.match(visible, message, name);
  }
});

test("problems are only named once, and a healthy connection has none", () => {
  assert.deepEqual(rowProblems(oneRow(), NOW), []);
  assert.deepEqual(rowProblems(oneRow({}, null), NOW), [], "not checked yet");
  // Failed tasks belong under Recent errors; they don't mark the connection.
  assert.deepEqual(rowProblems(oneRow({}, {}, { recentFailures: { p1: [{ taskId: "t", title: "x", status: "failed", at: iso(-1) }] } }), NOW), []);
  // Signed out: missing usage figures are a consequence, not a second problem.
  assert.deepEqual(
    rowProblems(oneRow({ authFailedAt: iso(-1) }, { authStatus: "missing", livenessStatus: "skipped", healthy: false, usageMetrics: undefined }), NOW),
    [{ tone: "bad", text: "Not signed in." }],
  );
  // A rejected login fails the liveness check as well.
  assert.deepEqual(
    rowProblems(oneRow({}, { authStatus: "error", authError: "expired", livenessStatus: "error", healthy: false }), NOW),
    [{ tone: "bad", text: "Authentication failed." }],
  );
  // Out of quota with no figures (an API key): still named, without a reset time.
  assert.deepEqual(
    rowProblems(oneRow({ type: "api" }, { providerType: "api", healthy: false, usageExhausted: true, livenessStatus: "skipped", usageMetrics: undefined }), NOW),
    [{ tone: "warn", text: "Usage limit reached." }],
  );
});

test("a connection without usage windows shows just its name and status, no empty meters", () => {
  const row = oneRow({ name: "Team API key", type: "api" }, { providerType: "api", usageMetrics: undefined, usageMetricsAt: undefined });
  const { html, visible, details } = card(row);
  assert.match(visible, /Team API key/);
  assert.match(visible, /Healthy/);
  assert.doesNotMatch(html, /role="meter"|5-hour window|7-day window/);
  assert.doesNotMatch(visible, /provider-problems|provider-usage/);
  assert.match(details, /Anthropic API/);

  // The figures are the provider's own JSON: a null window is left out rather than drawn empty.
  const partial = oneRow({}, { usageMetrics: { five_hour: null as never, seven_day: { utilization: 10, resets_at: iso(3600_000) } } });
  assert.deepEqual(usageWindows(partial).map((w) => w.label), ["7-day window"]);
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
