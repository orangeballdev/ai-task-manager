/**
 * The "You" menu at the bottom of the nav (the foot of the icon rail): what it contains, and the warning dot on its trigger. Pure and client-safe,
 * so it's unit-tested (__tests__/shell-components.test.tsx); src/components/shell/YouMenu.tsx
 * renders it.
 *
 * Contents, top to bottom:
 *  - (sign-in on and signed in) the user's name/email, Account & passkeys, Security & sign-in log
 *  - Provider health (with its status), Docs, Help, Settings
 *  - (sign-in on) Sign out, or Sign in when there's no session
 *
 * `authEnabled` is the "Require sign-in" setting (authRequired() in src/lib/auth/http.ts,
 * Settings → Security), read once by the root layout. With it off, no sign-in, sign-out or
 * account item appears anywhere.
 */
import type { HealthTone } from "./provider-health-view";
import { PROVIDER_HEALTH_HREF } from "./provider-health-view";

/**
 * Where "Provider health" goes. The single place to repoint it (it's the dedicated
 * provider health page today).
 */
export const YOU_MENU_HEALTH_HREF = PROVIDER_HEALTH_HREF;

/**
 * How the menu is placed: beside the rail, clamped to the viewport (Base UI flips/shifts it
 * to stay at least `collisionPadding` px inside the visible area, and caps its height to the
 * space available, scrolling inside).
 */
export const YOU_MENU_POSITION = { side: "right", align: "end", sideOffset: 8, collisionPadding: 8 } as const;

export interface YouMenuUser {
  name: string | null;
  email: string;
}

/** The overall provider health (useProviderHealth()); null while health checks are off. */
export interface YouMenuHealth {
  tone: HealthTone;
  title: string;
}

export type YouMenuIcon = "account" | "security" | "health" | "docs" | "help" | "settings" | "signin" | "signout";

export type YouMenuEntry =
  | { kind: "identity"; name: string | null; email: string }
  | { kind: "separator"; id: string }
  | {
      kind: "item";
      id: string;
      label: string;
      icon: YouMenuIcon;
      /** In-app link, external link (new tab), or an action AppShell handles. */
      href?: string;
      external?: boolean;
      action?: "help" | "sign-out";
      /** Provider health only: the status tone (the icon's colour). */
      tone?: HealthTone;
      /** Second line under the label. Left out when all is well: the green icon already says so. */
      detail?: string;
      /** Accessible name, when the label alone doesn't say what the icon's colour does. */
      ariaLabel?: string;
    };

export interface YouMenuOptions {
  authEnabled: boolean;
  user: YouMenuUser | null;
  health: YouMenuHealth | null;
  docsUrl: string;
}

/** The menu's entries, in order. */
export function youMenuEntries({ authEnabled, user, health, docsUrl }: YouMenuOptions): YouMenuEntry[] {
  const out: YouMenuEntry[] = [];
  if (authEnabled && user) {
    out.push({ kind: "identity", name: user.name, email: user.email });
    out.push({ kind: "separator", id: "sep-account" });
    out.push({ kind: "item", id: "account", label: "Account & passkeys", icon: "account", href: "/settings/account" });
    out.push({ kind: "item", id: "security", label: "Security & sign-in log", icon: "security", href: "/settings/security" });
    out.push({ kind: "separator", id: "sep-app" });
  }
  out.push({
    kind: "item",
    id: "provider-health",
    label: "Provider health",
    icon: "health",
    href: YOU_MENU_HEALTH_HREF,
    tone: health?.tone ?? "unknown",
    detail: health?.tone === "ok" ? undefined : health?.title,
    ariaLabel: health ? `Provider health: ${health.title}` : undefined,
  });
  out.push({ kind: "item", id: "docs", label: "Docs", icon: "docs", href: docsUrl, external: true });
  out.push({ kind: "item", id: "help", label: "Help", icon: "help", action: "help" });
  out.push({ kind: "item", id: "settings", label: "Settings", icon: "settings", href: "/settings" });
  if (authEnabled) {
    out.push({ kind: "separator", id: "sep-auth" });
    out.push(
      user
        ? { kind: "item", id: "sign-out", label: "Sign out", icon: "signout", action: "sign-out" }
        : { kind: "item", id: "sign-in", label: "Sign in", icon: "signin", href: "/login" },
    );
  }
  return out;
}

/**
 * The warning shown on the "You" trigger so a provider problem isn't hidden inside the
 * closed menu: unhealthy ("bad") or rate-limited / out of quota ("warn"). Null when fine,
 * unknown, or health checks are off.
 */
export function youMenuAlert(health: YouMenuHealth | null): { tone: "warn" | "bad"; label: string } | null {
  if (!health || (health.tone !== "warn" && health.tone !== "bad")) return null;
  return { tone: health.tone, label: health.title };
}
