/**
 * Unit tests for the smart provider picker — specifically the rule that a disabled AI
 * connection must never be selected to run a task, no matter how well it would otherwise
 * score (e.g. soonest-expiring CLI credentials, or being the only configured provider).
 *
 * Run with:
 *   npm test
 *   # or directly:
 *   npx tsx --test src/lib/__tests__/smart-provider.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  pickSmartProvider,
  getProvider,
  rankProvidersForSmartMode,
  findAlternateProvider,
  findSoonestThrottledProvider,
  isProviderPinned,
  findHandOffProvider,
  resolveAutoSwitch,
  releaseSmartTasksWaitingOnThrottle,
  type UsageLookup,
} from "../smart-provider.js";
import type { OAuthUsageMetrics } from "../health-check.js";

// Never reach the real usage API (or ~/.claude) from tests: by default no figures are known.
const noUsage: UsageLookup = async () => null;

function usageRenewingAt(sevenDayResetsAt: number, utilization = 10, fiveHourResetsAt = Date.now() + 3_600_000): OAuthUsageMetrics {
  return {
    five_hour: { utilization, resets_at: new Date(fiveHourResetsAt).toISOString() },
    seven_day: { utilization, resets_at: new Date(sevenDayResetsAt).toISOString() },
  };
}

function usageById(map: Record<string, OAuthUsageMetrics | null>): UsageLookup {
  return async (p) => map[p.id] ?? null;
}

type FakeProvider = {
  id: string;
  name: string;
  type: string;
  isEnabled: boolean;
  isDefault?: boolean;
  excludeFromSmartPicker?: boolean;
  throttledUntil?: Date | null;
  authFailedAt?: Date | null;
  credentialsJson?: string | null;
  configDir?: string | null;
  createdAt?: Date;
};

/** Minimal prisma stub exposing only what pickSmartProvider touches. */
function makePrismaStub(providers: FakeProvider[]) {
  return {
    aIProvider: {
      // Mirrors `findMany({ where: { isEnabled: true }, orderBy: { createdAt: "asc" } })` —
      // the where/orderBy args aren't inspected since this stub only ever gets called that
      // one way, but we still apply the isEnabled filter so a regression that drops the
      // real query's filter is caught by callers of this stub, not hidden here.
      findMany: async ({ where }: { where?: { isEnabled?: boolean } }) => {
        let result = providers.slice();
        if (where?.isEnabled !== undefined) {
          result = result.filter((p) => p.isEnabled === where.isEnabled);
        }
        result.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
        return result;
      },
    },
  };
}

type FindFirstWhere = {
  id?: { not?: string; notIn?: string[] };
  excludeFromSmartPicker?: boolean;
  isEnabled?: boolean;
  isDefault?: boolean;
  type?: string;
  throttledUntil?: { not?: null; lte?: Date } | null;
  OR?: { throttledUntil?: null | { lte?: Date } }[];
};

/**
 * Prisma stub covering the queries getProvider issues: the findMany pickSmartProvider uses,
 * plus findUnique/findFirst and the smart_provider_picker setting lookup.
 */
function makeGetProviderStub(providers: FakeProvider[], settings: Record<string, string> = {}) {
  const matches = (p: FakeProvider, where: FindFirstWhere = {}): boolean => {
    if (where.id?.not !== undefined && p.id === where.id.not) return false;
    if (where.id?.notIn && where.id.notIn.includes(p.id)) return false;
    if (where.excludeFromSmartPicker !== undefined && Boolean(p.excludeFromSmartPicker) !== where.excludeFromSmartPicker) return false;
    if (where.isEnabled !== undefined && p.isEnabled !== where.isEnabled) return false;
    if (where.isDefault !== undefined && Boolean(p.isDefault) !== where.isDefault) return false;
    if (where.type !== undefined && p.type !== where.type) return false;
    if (where.throttledUntil && "not" in where.throttledUntil && where.throttledUntil.not === null) {
      if (!p.throttledUntil) return false;
    }
    if (where.OR) {
      const ok = where.OR.some((clause) => {
        if (clause.throttledUntil === null) return !p.throttledUntil;
        if (clause.throttledUntil?.lte) {
          return !!p.throttledUntil && p.throttledUntil.getTime() <= clause.throttledUntil.lte.getTime();
        }
        return false;
      });
      if (!ok) return false;
    }
    return true;
  };

  return {
    ...makePrismaStub(providers),
    aIProvider: {
      ...makePrismaStub(providers).aIProvider,
      findUnique: async ({ where }: { where: { id: string } }) =>
        providers.find((p) => p.id === where.id) ?? null,
      findFirst: async ({ where, orderBy }: { where?: FindFirstWhere; orderBy?: Record<string, unknown> | readonly Record<string, unknown>[] } = {}) => {
        const result = providers.filter((p) => matches(p, where));
        const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).flatMap((o) => Object.keys(o));
        if (keys[0] === "throttledUntil") {
          result.sort((a, b) => (a.throttledUntil?.getTime() ?? 0) - (b.throttledUntil?.getTime() ?? 0));
        } else {
          result.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
          // `{ authFailedAt: { nulls: "first" } }`: working logins before failed ones (stable sort).
          if (keys.includes("authFailedAt")) result.sort((a, b) => Number(!!a.authFailedAt) - Number(!!b.authFailedAt));
        }
        return result[0] ?? null;
      },
    },
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        where.key in settings ? { key: where.key, value: settings[where.key] } : null,
    },
  };
}

function credentialsExpiringAt(expiresAt: number): string {
  return JSON.stringify({ claudeAiOauth: { expiresAt } });
}

describe("pickSmartProvider", () => {
  it("never picks a disabled provider, even when it's the only one configured", async () => {
    const prisma = makePrismaStub([
      { id: "disabled-1", name: "Disabled", type: "cli", isEnabled: false },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(), { usageLookup: noUsage });
    assert.equal(picked, null);
  });

  it("skips a disabled provider in favor of an enabled one, even if the disabled one would score better", async () => {
    const now = Date.now();
    const prisma = makePrismaStub([
      // Disabled CLI provider with credentials expiring very soon — would win on score
      // alone if isEnabled weren't checked.
      {
        id: "disabled-soon",
        name: "Disabled (expires soon)",
        type: "cli",
        isEnabled: false,
        credentialsJson: credentialsExpiringAt(now + 1000),
        createdAt: new Date(0),
      },
      {
        id: "enabled-later",
        name: "Enabled (expires later)",
        type: "cli",
        isEnabled: true,
        credentialsJson: credentialsExpiringAt(now + 100_000),
        createdAt: new Date(1),
      },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(), { usageLookup: noUsage });
    assert.equal(picked, "enabled-later");
  });

  it("picks the enabled CLI provider whose credentials expire soonest", async () => {
    const now = Date.now();
    const prisma = makePrismaStub([
      {
        id: "expires-later",
        name: "Expires later",
        type: "cli",
        isEnabled: true,
        credentialsJson: credentialsExpiringAt(now + 100_000),
        createdAt: new Date(0),
      },
      {
        id: "expires-soonest",
        name: "Expires soonest",
        type: "cli",
        isEnabled: true,
        credentialsJson: credentialsExpiringAt(now + 1_000),
        createdAt: new Date(1),
      },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(), { usageLookup: noUsage });
    assert.equal(picked, "expires-soonest");
  });

  it("skips throttled providers even when enabled", async () => {
    const now = Date.now();
    const prisma = makePrismaStub([
      {
        id: "throttled",
        name: "Throttled",
        type: "api",
        isEnabled: true,
        throttledUntil: new Date(now + 60_000),
        createdAt: new Date(0),
      },
      {
        id: "available",
        name: "Available",
        type: "api",
        isEnabled: true,
        throttledUntil: null,
        createdAt: new Date(1),
      },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(), { usageLookup: noUsage });
    assert.equal(picked, "available");
  });

  it("skips a provider marked excludeFromSmartPicker even when it would otherwise score best", async () => {
    const now = Date.now();
    const prisma = makePrismaStub([
      // Would win on score alone (expires soonest) if the exclude flag weren't checked.
      {
        id: "excluded-soon",
        name: "Excluded (expires soon)",
        type: "cli",
        isEnabled: true,
        excludeFromSmartPicker: true,
        credentialsJson: credentialsExpiringAt(now + 1_000),
        createdAt: new Date(0),
      },
      {
        id: "included-later",
        name: "Included (expires later)",
        type: "cli",
        isEnabled: true,
        credentialsJson: credentialsExpiringAt(now + 100_000),
        createdAt: new Date(1),
      },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(), { usageLookup: noUsage });
    assert.equal(picked, "included-later");
  });

  it("returns null when the only enabled provider is excluded from smart picking", async () => {
    const prisma = makePrismaStub([
      { id: "excluded", name: "Excluded", type: "cli", isEnabled: true, excludeFromSmartPicker: true },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(), { usageLookup: noUsage });
    assert.equal(picked, null);
  });

  it("returns null when every enabled provider is throttled", async () => {
    const now = Date.now();
    const prisma = makePrismaStub([
      { id: "throttled-api", name: "Throttled", type: "api", isEnabled: true, throttledUntil: new Date(now + 60_000), createdAt: new Date(0) },
      { id: "throttled-cli", name: "Throttled CLI", type: "cli", isEnabled: true, throttledUntil: new Date(now + 60_000), createdAt: new Date(1) },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(), { usageLookup: noUsage });
    assert.equal(picked, null);
  });

  it("still picks a CLI provider whose stored access token has expired (the CLI refreshes it)", async () => {
    // Regression: an expired access token used to drop the account entirely, so two Claude
    // accounts with stale stored tokens left the smart picker empty and the default ran.
    const now = Date.now();
    const prisma = makePrismaStub([
      { id: "api", name: "API", type: "api", isEnabled: true, createdAt: new Date(0) },
      { id: "expired-cli", name: "Expired CLI", type: "cli", isEnabled: true, credentialsJson: credentialsExpiringAt(now - 1_000), createdAt: new Date(1) },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(), { usageLookup: noUsage });
    assert.equal(picked, "expired-cli");
  });

  it("skips an account whose login has failed, even when its usage figures rank it first", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const client = makePrismaStub([
      { id: "dead", name: "dead", type: "cli", isEnabled: true, authFailedAt: new Date(), createdAt: new Date(1) },
      { id: "ok", name: "ok", type: "cli", isEnabled: true, createdAt: new Date(2) },
    ]);
    const picked = await pickSmartProvider(client, new Date(), {
      // The usage API still accepts the dead login's access token, and it renews sooner.
      usageLookup: usageById({ dead: usageRenewingAt(Date.now() + DAY), ok: usageRenewingAt(Date.now() + 5 * DAY) }),
    });
    assert.equal(picked, "ok");
  });

  it("returns null when the only enabled provider's login has failed", async () => {
    const client = makePrismaStub([{ id: "dead", name: "dead", type: "cli", isEnabled: true, authFailedAt: new Date() }]);
    assert.equal(await pickSmartProvider(client, new Date(), { usageLookup: noUsage }), null);
  });

  it("prefers the Claude account whose weekly usage renews soonest, regardless of token expiry", async () => {
    const now = Date.now();
    const day = 86_400_000;
    const prisma = makePrismaStub([
      // Created first and its access token expires sooner — the old ordering would pick it.
      { id: "default-acct", name: "Default", type: "cli", isEnabled: true, isDefault: true, credentialsJson: credentialsExpiringAt(now + 1_000), createdAt: new Date(0) },
      { id: "renews-soon", name: "Renews soon", type: "cli", isEnabled: true, credentialsJson: credentialsExpiringAt(now - 1_000), createdAt: new Date(1) },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(now), {
      usageLookup: usageById({
        "default-acct": usageRenewingAt(now + 5 * day),
        "renews-soon": usageRenewingAt(now + 1 * day),
      }),
    });
    assert.equal(picked, "renews-soon");
  });

  it("skips an account whose usage is spent in favour of one that still has capacity", async () => {
    const now = Date.now();
    const day = 86_400_000;
    const prisma = makePrismaStub([
      { id: "spent", name: "Spent", type: "cli", isEnabled: true, configDir: "/nonexistent-test-dir", createdAt: new Date(0) },
      { id: "fresh", name: "Fresh", type: "cli", isEnabled: true, configDir: "/nonexistent-test-dir", createdAt: new Date(1) },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(now), {
      usageLookup: usageById({
        spent: usageRenewingAt(now + 1 * day, 100),
        fresh: usageRenewingAt(now + 6 * day, 20),
      }),
    });
    assert.equal(picked, "fresh");
  });

  it("ranks accounts with known usage ahead of ones whose usage couldn't be read", async () => {
    const now = Date.now();
    const prisma = makePrismaStub([
      { id: "unknown", name: "Unknown", type: "cli", isEnabled: true, credentialsJson: credentialsExpiringAt(now + 1_000), createdAt: new Date(0) },
      { id: "known", name: "Known", type: "cli", isEnabled: true, createdAt: new Date(1) },
    ]);

    const picked = await pickSmartProvider(prisma, new Date(now), {
      usageLookup: usageById({ known: usageRenewingAt(now + 6 * 86_400_000) }),
    });
    assert.equal(picked, "known");
  });
});

it("getProvider's smart pick beats the default when another account renews sooner", async () => {
  const now = Date.now();
  const prisma = makeGetProviderStub(
    [
      { id: "default-acct", name: "Default", type: "cli", isEnabled: true, isDefault: true, createdAt: new Date(0) },
      { id: "renews-soon", name: "Renews soon", type: "cli", isEnabled: true, createdAt: new Date(1) },
    ],
    { smart_provider_picker: "true" },
  );

  const { provider, source } = await getProvider(
    {
      now: new Date(now),
      usageLookup: usageById({
        "default-acct": usageRenewingAt(now + 5 * 86_400_000),
        "renews-soon": usageRenewingAt(now + 86_400_000),
      }),
    },
    prisma,
  );
  assert.equal(provider?.id, "renews-soon");
  assert.equal(source, "smart");
});

describe("getProvider", () => {
  const soon = () => new Date(Date.now() + 60_000);

  it("uses an explicitly chosen provider even when smart picking is enabled", async () => {
    const prisma = makeGetProviderStub(
      [
        { id: "chosen", name: "Chosen", type: "cli", isEnabled: true, createdAt: new Date(1) },
        { id: "smarter", name: "Smarter", type: "cli", isEnabled: true, isDefault: true, createdAt: new Date(0) },
      ],
      { smart_provider_picker: "true" },
    );

    const { provider } = await getProvider({ usageLookup: noUsage, explicitProviderId: "chosen" }, prisma);
    assert.equal(provider?.id, "chosen");
  });

  it("falls through to another provider when the explicit one is disabled", async () => {
    const prisma = makeGetProviderStub([
      { id: "disabled", name: "Disabled", type: "cli", isEnabled: false },
      { id: "enabled-default", name: "Default", type: "cli", isEnabled: true, isDefault: true, createdAt: new Date(0) },
    ]);

    const { provider } = await getProvider({ usageLookup: noUsage, explicitProviderId: "disabled" }, prisma);
    assert.equal(provider?.id, "enabled-default");
  });

  it("switches away from a throttled explicit provider by default", async () => {
    const prisma = makeGetProviderStub([
      { id: "throttled", name: "Throttled", type: "cli", isEnabled: true, throttledUntil: soon(), createdAt: new Date(0) },
      { id: "available", name: "Available", type: "cli", isEnabled: true, createdAt: new Date(1) },
    ]);

    const { provider, throttledFallback } = await getProvider({ usageLookup: noUsage, explicitProviderId: "throttled" }, prisma);
    assert.equal(provider?.id, "available");
    assert.equal(throttledFallback, null);
  });

  it("waits on a throttled explicit provider when autoSwitch is off", async () => {
    const prisma = makeGetProviderStub([
      { id: "throttled", name: "Throttled", type: "cli", isEnabled: true, throttledUntil: soon(), createdAt: new Date(0) },
      { id: "available", name: "Available", type: "cli", isEnabled: true, createdAt: new Date(1) },
    ]);

    const { provider, throttledFallback } = await getProvider(
      { explicitProviderId: "throttled", autoSwitch: false, usageLookup: noUsage },
      prisma,
    );
    assert.equal(provider, null);
    assert.equal(throttledFallback?.id, "throttled");
  });

  it("falls back to any enabled provider when the default is disabled", async () => {
    const prisma = makeGetProviderStub([
      { id: "disabled-default", name: "Disabled default", type: "cli", isEnabled: false, isDefault: true },
      { id: "enabled-other", name: "Other", type: "cli", isEnabled: true, createdAt: new Date(0) },
    ]);

    const { provider } = await getProvider({ usageLookup: noUsage }, prisma);
    assert.equal(provider?.id, "enabled-other");
  });

  it("skips a provider excluded from smart picking in favor of the next-best pick", async () => {
    const prisma = makeGetProviderStub(
      [
        { id: "excluded", name: "Excluded", type: "cli", isEnabled: true, excludeFromSmartPicker: true, createdAt: new Date(0) },
        { id: "eligible", name: "Eligible", type: "cli", isEnabled: true, createdAt: new Date(1) },
      ],
      { smart_provider_picker: "true" },
    );

    const { provider, source } = await getProvider({ usageLookup: noUsage }, prisma);
    assert.equal(provider?.id, "eligible");
    assert.equal(source, "smart");
  });

  it("never lands a smart-mode pick on an excluded default, but still uses it explicitly or outside smart mode", async () => {
    const providers = [
      { id: "excluded-default", name: "Excluded default", type: "cli", isEnabled: true, isDefault: true, excludeFromSmartPicker: true, createdAt: new Date(0) },
    ];

    // Global smart picker on: the default is an automatic pick, so the exclusion wins.
    const globalSmart = await getProvider({ usageLookup: noUsage }, makeGetProviderStub(providers, { smart_provider_picker: "true" }));
    assert.equal(globalSmart.provider, null);
    assert.equal(globalSmart.smartMode, true);

    // Same for a task that opted into smart picking.
    const perTask = await getProvider({ usageLookup: noUsage, useSmartProvider: true }, makeGetProviderStub(providers));
    assert.equal(perTask.provider, null);
    assert.equal(perTask.throttledFallback, null);

    // Outside smart mode it's still the default.
    const plain = await getProvider({ usageLookup: noUsage }, makeGetProviderStub(providers));
    assert.equal(plain.provider?.id, "excluded-default");
    assert.equal(plain.source, "default");
    assert.equal(plain.smartMode, false);

    // And it's still selectable explicitly, even with the global smart picker on.
    const viaExplicit = await getProvider(
      { usageLookup: noUsage, explicitProviderId: "excluded-default" },
      makeGetProviderStub(providers, { smart_provider_picker: "true" }),
    );
    assert.equal(viaExplicit.provider?.id, "excluded-default");
    assert.equal(viaExplicit.source, "explicit");
  });

  it("skips an excluded default in smart mode in favour of another usable provider", async () => {
    const prisma = makeGetProviderStub(
      [
        { id: "excluded-default", name: "Excluded default", type: "cli", isEnabled: true, isDefault: true, excludeFromSmartPicker: true, createdAt: new Date(0) },
        { id: "throttled", name: "Throttled", type: "cli", isEnabled: true, throttledUntil: soon(), createdAt: new Date(1) },
      ],
      { smart_provider_picker: "true" },
    );

    const { provider, throttledFallback } = await getProvider({ usageLookup: noUsage }, prisma);
    assert.equal(provider, null);
    assert.equal(throttledFallback?.id, "throttled");
  });

  it("doesn't fall back to a smart-picker-excluded provider when the smart pick comes up empty", async () => {
    const prisma = makeGetProviderStub(
      [
        { id: "excluded", name: "Excluded", type: "cli", isEnabled: true, excludeFromSmartPicker: true, createdAt: new Date(0) },
        { id: "throttled", name: "Throttled", type: "cli", isEnabled: true, throttledUntil: soon(), createdAt: new Date(1) },
      ],
    );

    const { provider, throttledFallback } = await getProvider({ usageLookup: noUsage, useSmartProvider: true }, prisma);
    assert.equal(provider, null);
    assert.equal(throttledFallback?.id, "throttled");

    // Outside smart mode the last-resort fallback may still use it.
    const plain = await getProvider({ usageLookup: noUsage }, prisma);
    assert.equal(plain.provider?.id, "excluded");
    assert.equal(plain.source, "fallback");
  });

  it("doesn't park a smart task on a throttled smart-picker-excluded provider", async () => {
    const prisma = makeGetProviderStub([
      { id: "excluded", name: "Excluded", type: "cli", isEnabled: true, excludeFromSmartPicker: true, throttledUntil: soon(), createdAt: new Date(0) },
    ]);

    const { provider, throttledFallback } = await getProvider({ usageLookup: noUsage, useSmartProvider: true }, prisma);
    assert.equal(provider, null);
    assert.equal(throttledFallback, null);
  });

  it("re-picks for a smart task whose recorded provider is now excluded from smart picking", async () => {
    const prisma = makeGetProviderStub([
      { id: "excluded", name: "Excluded", type: "cli", isEnabled: true, excludeFromSmartPicker: true, createdAt: new Date(0) },
      { id: "eligible", name: "Eligible", type: "cli", isEnabled: true, createdAt: new Date(1) },
    ]);

    const smart = await getProvider({ usageLookup: noUsage, useSmartProvider: true, explicitProviderId: "excluded" }, prisma);
    assert.equal(smart.provider?.id, "eligible");
    assert.equal(smart.source, "smart");

    // A task pinned to it (not in smart mode) still uses it.
    const pinned = await getProvider({ usageLookup: noUsage, explicitProviderId: "excluded" }, prisma);
    assert.equal(pinned.provider?.id, "excluded");
    assert.equal(pinned.source, "explicit");
  });

  it("reports the soonest-resetting provider when everything is throttled", async () => {
    const prisma = makeGetProviderStub(
      [
        { id: "later", name: "Later", type: "cli", isEnabled: true, throttledUntil: new Date(Date.now() + 600_000), createdAt: new Date(0) },
        { id: "sooner", name: "Sooner", type: "cli", isEnabled: true, throttledUntil: new Date(Date.now() + 60_000), createdAt: new Date(1) },
      ],
      { smart_provider_picker: "true" },
    );

    const { provider, throttledFallback } = await getProvider({ usageLookup: noUsage, useSmartProvider: true }, prisma);
    assert.equal(provider, null);
    assert.equal(throttledFallback?.id, "sooner");
  });

  it("returns nothing at all when no provider is configured", async () => {
    const prisma = makeGetProviderStub([]);

    const { provider, throttledFallback } = await getProvider({ usageLookup: noUsage }, prisma);
    assert.equal(provider, null);
    assert.equal(throttledFallback, null);
  });

  it("restricts to the requested provider type, ignoring a disabled one of that type", async () => {
    const prisma = makeGetProviderStub([
      { id: "cli-default", name: "CLI", type: "cli", isEnabled: true, isDefault: true, createdAt: new Date(0) },
      { id: "api-disabled", name: "API disabled", type: "api", isEnabled: false, createdAt: new Date(1) },
      { id: "api-live", name: "API live", type: "api", isEnabled: true, createdAt: new Date(2) },
    ]);

    // Without a type filter the enabled default (a CLI provider) wins.
    assert.equal((await getProvider({ usageLookup: noUsage }, prisma)).provider?.id, "cli-default");
    // With one, only enabled providers of that type are eligible.
    assert.equal((await getProvider({ usageLookup: noUsage, type: "api" }, prisma)).provider?.id, "api-live");
  });
});

describe("rankProvidersForSmartMode", () => {
  const NOW = new Date("2026-01-01T00:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;
  const inDays = (n: number) => new Date(NOW.getTime() + n * DAY);
  const provider = (id: string, remainingPercent: number | null, renewsAt: Date | null) => ({
    id,
    isEnabled: true,
    remainingPercent,
    renewsAt,
  });
  const topId = (providers: Parameters<typeof rankProvidersForSmartMode>[0]) =>
    rankProvidersForSmartMode(providers, NOW)[0]?.id;

  it("picks the provider renewing soonest over one with slightly more left", () => {
    assert.equal(topId([provider("B", 45, inDays(5)), provider("A", 50, inDays(2))]), "A");
  });

  it("picks the provider renewing soonest even when it has far less left", () => {
    assert.equal(topId([provider("B", 90, inDays(5)), provider("A", 5, inDays(2))]), "A");
  });

  it("skips a provider with 0% remaining", () => {
    assert.equal(topId([provider("A", 0, inDays(1)), provider("B", 40, inDays(3))]), "B");
  });

  it("breaks a renewal-time tie by the higher remaining percentage", () => {
    assert.equal(topId([provider("A", 30, inDays(2)), provider("B", 60, inDays(2))]), "B");
  });

  it("ranks a provider without a renewal date after one that has one", () => {
    assert.equal(topId([provider("A", 90, null), provider("B", 10, inDays(6))]), "B");
  });

  it("drops disabled, throttled, failed-login and unavailable providers", () => {
    const ranked = rankProvidersForSmartMode(
      [
        { ...provider("disabled", 50, inDays(1)), isEnabled: false },
        { ...provider("dead-login", 50, inDays(1)), authFailedAt: inDays(-1) },
        { ...provider("throttled", 50, inDays(1)), throttledUntil: inDays(1) },
        { ...provider("spent", 50, inDays(1)), available: false },
        provider("ok", 50, inDays(4)),
      ],
      NOW,
    );
    assert.deepEqual(ranked.map((p) => p.id), ["ok"]);
  });

  it("treats a renewal date in the past as no renewal date", () => {
    assert.equal(topId([provider("stale", 50, inDays(-1)), provider("fresh", 50, inDays(3))]), "fresh");
  });
});

it("pickSmartProvider breaks a renewal tie by remaining percentage", async () => {
  const renews = Date.now() + 2 * 24 * 60 * 60 * 1000;
  const client = makePrismaStub([
    { id: "low", name: "low", type: "cli", isEnabled: true, createdAt: new Date(1) },
    { id: "high", name: "high", type: "cli", isEnabled: true, createdAt: new Date(2) },
  ]);
  const picked = await pickSmartProvider(client, new Date(), {
    usageLookup: usageById({ low: usageRenewingAt(renews, 70), high: usageRenewingAt(renews, 40) }),
  });
  assert.equal(picked, "high");
});

describe("hand-off helpers", () => {
  const soon = (ms: number) => new Date(Date.now() + ms);

  it("findAlternateProvider skips smart-picker-excluded providers only when asked to", async () => {
    const prisma = makeGetProviderStub([
      { id: "current", name: "Current", type: "cli", isEnabled: true, createdAt: new Date(0) },
      { id: "excluded", name: "Excluded", type: "cli", isEnabled: true, excludeFromSmartPicker: true, createdAt: new Date(1) },
      { id: "eligible", name: "Eligible", type: "cli", isEnabled: true, createdAt: new Date(2) },
    ]);

    assert.equal((await findAlternateProvider("current", prisma))?.id, "excluded");
    assert.equal((await findAlternateProvider("current", prisma, new Date(), { smartPickableOnly: true }))?.id, "eligible");
    assert.equal(await findAlternateProvider(["current", "eligible"], prisma, new Date(), { smartPickableOnly: true }), null);
  });

  it("findAlternateProvider tries connections with a working login before one whose login failed", async () => {
    const prisma = makeGetProviderStub([
      { id: "current", name: "Current", type: "cli", isEnabled: true, createdAt: new Date(0) },
      { id: "dead", name: "Dead", type: "cli", isEnabled: true, authFailedAt: new Date(), createdAt: new Date(1) },
      { id: "ok", name: "Ok", type: "cli", isEnabled: true, createdAt: new Date(2) },
    ]);
    assert.equal((await findAlternateProvider("current", prisma))?.id, "ok");
    // …but a failed login is still better than nothing.
    assert.equal((await findAlternateProvider(["current", "ok"], prisma))?.id, "dead");
  });

  it("findSoonestThrottledProvider skips smart-picker-excluded providers only when asked to", async () => {
    const prisma = makeGetProviderStub([
      { id: "excluded", name: "Excluded", type: "cli", isEnabled: true, excludeFromSmartPicker: true, throttledUntil: soon(60_000), createdAt: new Date(0) },
      { id: "eligible", name: "Eligible", type: "cli", isEnabled: true, throttledUntil: soon(600_000), createdAt: new Date(1) },
    ]);

    assert.equal((await findSoonestThrottledProvider(prisma))?.id, "excluded");
    assert.equal((await findSoonestThrottledProvider(prisma, undefined, { smartPickableOnly: true }))?.id, "eligible");
  });
});

describe("isProviderPinned", () => {
  it("treats a provider the user picked as a pin", () => {
    assert.equal(isProviderPinned({ aiProviderId: "a", useSmartProvider: false, autoAssignedProviderId: null }), true);
  });
  it("a different pick than the worker's earlier assignment is still a pin", () => {
    assert.equal(isProviderPinned({ aiProviderId: "a", useSmartProvider: false, autoAssignedProviderId: "b" }), true);
  });
  it("a provider the worker assigned itself is not a pin", () => {
    assert.equal(isProviderPinned({ aiProviderId: "a", useSmartProvider: false, autoAssignedProviderId: "a" }), false);
  });
  it("smart and default tasks are never pinned", () => {
    assert.equal(isProviderPinned({ aiProviderId: "a", useSmartProvider: true, autoAssignedProviderId: null }), false);
    assert.equal(isProviderPinned({ aiProviderId: null, useSmartProvider: false, autoAssignedProviderId: null }), false);
  });
});

describe("throttled provider fail-over for smart tasks", () => {
  const inMs = (ms: number) => new Date(Date.now() + ms);
  // Three Claude accounts ranked by weekly renewal: a (soonest) → b → c.
  const usage = usageById({
    a: usageRenewingAt(Date.now() + 1 * 86_400_000),
    b: usageRenewingAt(Date.now() + 2 * 86_400_000),
    c: usageRenewingAt(Date.now() + 3 * 86_400_000),
  });
  const accounts = (overrides: Record<string, Partial<FakeProvider>> = {}): FakeProvider[] =>
    // c is the oldest connection, so "first usable by createdAt" would pick it, not the picker's choice.
    ["c", "b", "a"].map((id, i) => ({ id, name: id.toUpperCase(), type: "cli", isEnabled: true, createdAt: new Date(i), ...overrides[id] }));

  it("new smart tasks skip the throttled top pick for the next-ranked provider", async () => {
    const prisma = makeGetProviderStub(accounts({ a: { throttledUntil: inMs(3_600_000) } }));
    // Several tasks resolving at once all land on the same next-best provider, never the throttled one.
    const picks = await Promise.all([1, 2, 3].map(() => getProvider({ useSmartProvider: true, usageLookup: usage }, prisma)));
    for (const r of picks) {
      assert.equal(r.provider?.id, "b");
      assert.equal(r.source, "smart");
    }
  });

  it("a retried smart task re-runs the picker instead of reusing its throttled recorded provider", async () => {
    const prisma = makeGetProviderStub(accounts({ a: { throttledUntil: inMs(3_600_000) } }));
    const r = await getProvider({ useSmartProvider: true, explicitProviderId: "a", autoSwitch: true, usageLookup: usage }, prisma);
    assert.equal(r.provider?.id, "b");
    assert.equal(r.source, "smart");
  });

  it("re-picks even when auto-switch is off — the smart picker chooses for smart tasks", async () => {
    const prisma = makeGetProviderStub(accounts({ a: { throttledUntil: inMs(3_600_000) } }));
    const r = await getProvider({ useSmartProvider: true, explicitProviderId: "a", autoSwitch: false, usageLookup: usage }, prisma);
    assert.equal(r.provider?.id, "b");
    assert.equal(r.throttledFallback, null);
  });

  it("keeps a non-smart task's auto-switch-off wait on its throttled provider", async () => {
    const prisma = makeGetProviderStub(accounts({ a: { throttledUntil: inMs(3_600_000) } }));
    const r = await getProvider({ explicitProviderId: "a", autoSwitch: false, usageLookup: usage }, prisma);
    assert.equal(r.provider, null);
    assert.equal(r.throttledFallback?.id, "a");
  });

  it("doesn't reuse a recorded provider whose login has failed", async () => {
    const prisma = makeGetProviderStub(accounts({ a: { authFailedAt: new Date() } }));
    const r = await getProvider({ useSmartProvider: true, explicitProviderId: "a", usageLookup: usage }, prisma);
    assert.equal(r.provider?.id, "b");
  });

  it("keeps a smart task on its recorded provider while that one is still a valid pick", async () => {
    const prisma = makeGetProviderStub(accounts());
    const r = await getProvider({ useSmartProvider: true, explicitProviderId: "b", usageLookup: usage }, prisma);
    assert.equal(r.provider?.id, "b");
    assert.equal(r.source, "explicit");
  });

  it("makes a throttled provider eligible again once its throttle has expired", async () => {
    const prisma = makeGetProviderStub(accounts({ a: { throttledUntil: new Date(Date.now() - 1_000) } }));
    const r = await getProvider({ useSmartProvider: true, explicitProviderId: "b", usageLookup: usage }, prisma);
    // The recorded provider is still fine, so it stays — but a fresh pick goes back to a.
    assert.equal(r.provider?.id, "b");
    const fresh = await getProvider({ useSmartProvider: true, usageLookup: usage }, prisma);
    assert.equal(fresh.provider?.id, "a");
  });

  it("waits on the soonest reset (no failure) when every smart-pickable provider is throttled", async () => {
    const prisma = makeGetProviderStub(accounts({
      a: { throttledUntil: inMs(3_600_000) },
      b: { throttledUntil: inMs(600_000) },
      c: { throttledUntil: inMs(7_200_000) },
    }));
    const r = await getProvider({ useSmartProvider: true, explicitProviderId: "a", usageLookup: usage }, prisma);
    assert.equal(r.provider, null);
    assert.equal(r.throttledFallback?.id, "b");
  });

  it("rate-limit hand-off for a smart task goes to the picker's next choice, not the oldest connection", async () => {
    const prisma = makeGetProviderStub(accounts({ a: { throttledUntil: inMs(3_600_000) } }));
    assert.equal((await findHandOffProvider("a", { smartPickableOnly: true, usageLookup: usage }, prisma))?.id, "b");
    // Excluded even if its throttle hadn't been written yet.
    const unrecorded = makeGetProviderStub(accounts());
    assert.equal((await findHandOffProvider("a", { smartPickableOnly: true, usageLookup: usage }, unrecorded))?.id, "b");
    // Outside smart mode it's the plain "any usable provider" hand-off.
    assert.equal((await findHandOffProvider("a", {}, prisma))?.id, "c");
  });

  it("hand-off falls back to any usable smart-pickable provider when the picker has nothing", async () => {
    const spent: OAuthUsageMetrics = {
      five_hour: { utilization: 100, resets_at: inMs(3_600_000).toISOString() },
      seven_day: { utilization: 100, resets_at: inMs(86_400_000).toISOString() },
    };
    const prisma = makeGetProviderStub(accounts({ a: { throttledUntil: inMs(3_600_000) } }));
    const r = await findHandOffProvider("a", { smartPickableOnly: true, usageLookup: async () => spent }, prisma);
    assert.equal(r?.id, "c");
    // …and nothing when every other provider is throttled too.
    const allThrottled = makeGetProviderStub(accounts({
      a: { throttledUntil: inMs(1) }, b: { throttledUntil: inMs(60_000) }, c: { throttledUntil: inMs(60_000) },
    }));
    assert.equal(await findHandOffProvider("a", { smartPickableOnly: true, usageLookup: usage }, allThrottled), null);
  });

  it("resolveAutoSwitch: smart tasks always switch, pinned never, others follow the setting", () => {
    assert.equal(resolveAutoSwitch({ settingValue: "false", useSmartProvider: true, pinned: false }), true);
    assert.equal(resolveAutoSwitch({ settingValue: undefined, useSmartProvider: false, pinned: false }), true);
    assert.equal(resolveAutoSwitch({ settingValue: "false", useSmartProvider: false, pinned: false }), false);
    assert.equal(resolveAutoSwitch({ settingValue: "true", useSmartProvider: false, pinned: true }), false);
  });

  describe("releaseSmartTasksWaitingOnThrottle", () => {
    function stub(providers: FakeProvider[]) {
      const base = makeGetProviderStub(providers);
      const calls: unknown[] = [];
      return {
        calls,
        client: {
          ...base,
          aIProvider: {
            ...base.aIProvider,
            findFirst: async ({ where }: { where: FindFirstWhere & { authFailedAt?: null } }) => {
              const p = await base.aIProvider.findFirst({ where });
              return p && where.authFailedAt === null && p.authFailedAt ? null : p;
            },
          },
          task: { updateMany: async (args: unknown) => { calls.push(args); return { count: 2 }; } },
        },
      };
    }

    it("wakes parked smart tasks once a smart-pickable provider has capacity", async () => {
      const now = new Date();
      const { client, calls } = stub(accounts({ a: { throttledUntil: inMs(3_600_000) } }));
      assert.equal(await releaseSmartTasksWaitingOnThrottle(client, now), 2);
      assert.deepEqual(calls, [{
        where: { status: "throttled", useSmartProvider: true, nextRetryAt: { gt: now } },
        data: { nextRetryAt: now },
      }]);
    });

    it("leaves them parked while every eligible provider is throttled, excluded or logged out", async () => {
      const { client, calls } = stub(accounts({
        a: { throttledUntil: inMs(3_600_000) },
        b: { excludeFromSmartPicker: true },
        c: { authFailedAt: new Date() },
      }));
      assert.equal(await releaseSmartTasksWaitingOnThrottle(client), 0);
      assert.equal(calls.length, 0);
    });
  });
});
