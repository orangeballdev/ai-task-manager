// The Calm Duet shell's components (src/components/shell/*) rendered to HTML with
// react-dom/server: the icon rail (the app's one nav bar) with its labels, tooltips and badges,
// the drawer button, the "You" menu (provider health, Docs, Help; sign-in items only when
// sign-in is on; the unhealthy-provider dot; staying inside the viewport) and the header without
// those controls. Behaviour (the drawer state machine, the status mapping) is in shell.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { IconRail, type IconRailProps } from "@/components/shell/IconRail";
import { PageHeader } from "@/components/shell/PageHeader";
import { StatusWord } from "@/components/shell/StatusWord";
import type { ShellData, ShellTask } from "@/lib/shell";
import { readFileSync } from "node:fs";
import path from "node:path";
import { YOU_MENU_HEALTH_HREF, YOU_MENU_POSITION, youMenuAlert, youMenuEntries, type YouMenuEntry } from "@/lib/you-menu";
import { PROVIDER_HEALTH_HREF } from "@/lib/provider-health-view";

const root = path.resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const noop = () => {};
const count = (html: string, needle: string) => html.split(needle).length - 1;

const row = (over: Partial<ShellTask> = {}): ShellTask => ({
  id: "t1",
  title: "iOS app missing “Only highlight dates everyone can make” option",
  workload: "coding",
  status: "awaiting_approval",
  statusLabel: "Needs you",
  tone: "needs",
  needsYou: true,
  context: "whosfreewhen-app",
  contextIsRepo: true,
  updatedAt: "2026-12-21T10:00:00.000Z",
  ...over,
});

const data = (over: Partial<ShellData> = {}): ShellData => ({
  recent: [row(), row({ id: "t2", title: "Duet shell", status: "running", statusLabel: "Running", tone: "running", needsYou: false, context: "design", contextIsRepo: false })],
  needsYouCount: 7,
  taskCount: 38,
  workloads: [
    { id: "coding", label: "Coding", icon: "Code2" },
    { id: "video", label: "Video", icon: "Clapperboard" },
  ],
  agents: [],
  ...over,
});

const rail = (over: Partial<IconRailProps> = {}) =>
  renderToStaticMarkup(
    <IconRail data={data()} active={null} onSearch={noop} you={{ authEnabled: false, user: null, health: null, docsUrl: "https://example.test/docs/", onHelp: noop }} {...over} />,
  );

test("the icon rail labels every item and gives it a tooltip", () => {
  const html = rail({ active: "tasks" });
  for (const label of ["Search", "Inbox — 7 need you", "Assistant", "Task board, 38 tasks", "Agents", "Files", "Skills", "Repositories", "Vault", "Analytics", "Teams", "Webhooks", "New task"]) {
    assert.ok(html.includes(`aria-label="${label}"`), label);
  }
  assert.match(html, /data-tip="Search  ⌘K"/);
  for (const href of ["/inbox", "/chat", "/tasks/kanban", "/agents", "/files", "/skills", "/repositories", "/vault", "/analytics", "/teams", "/webhooks", "/tasks/new"]) {
    assert.ok(html.includes(`href="${href}"`), href);
  }
  // Nav bar pages are top-level routes, never Settings sub-pages (Settings lives in the You menu).
  assert.doesNotMatch(html, /href="\/settings\//);
  // Workloads are the board's own filter chips, not rail items.
  assert.doesNotMatch(html, /workload=/);
  assert.equal(count(html, 'aria-current="page"'), 1);
  // Without a board, Tasks opens the list.
  assert.match(rail({ taskBoardEnabled: false }), /aria-label="Tasks, 38 tasks"/);
  // The task list isn't a rail item (the palette's Jump to has it); the board item stays lit on it.
  assert.doesNotMatch(html, /aria-label="Task list"/);
  assert.doesNotMatch(html, /href="\/tasks"/);
  assert.equal(count(rail({ active: "task-list" }), 'aria-current="page"'), 1);
  // No overflow menu: every page is a rail item.
  assert.doesNotMatch(html, /More pages/);
  assert.equal(count(rail({ active: "teams" }), 'aria-current="page"'), 1);
  assert.match(rail({ active: "teams" }), /aria-current="page"[^>]*href="\/teams"|href="\/teams"[^>]*aria-current="page"/);
});

test("the rail is the only nav bar", () => {
  assert.doesNotMatch(read("src/components/shell/AppShell.tsx"), /<Sidebar/);
  assert.doesNotMatch(rail(), /Expand sidebar|Collapse sidebar/);
});

test("pending suggestions get their own item only while there are some", () => {
  const html = rail({ pendingSuggestions: 2 });
  assert.match(html, /aria-label="Suggested rules — 2 suggested"/);
  assert.doesNotMatch(html, /href="\/suggested-tasks"/);
});

test("the Agents item counts the agents that need the user", () => {
  const agent = { id: "a1", name: "Obi Developer", href: "/agents/a1", initials: "OD", avatarBg: "#d9e6ff", avatarFg: "#2c4f9e", statusLabel: "Blocked", tone: "blocked" as const, needsYou: true };
  assert.match(rail({ data: data({ agents: [agent, { ...agent, id: "a2", needsYou: false }] }) }), /aria-label="Agents — 1 needs you"/);
});

test("the page header shows the title and a drawer button wired to the drawer", () => {
  const closed = renderToStaticMarkup(<PageHeader title="Inbox" icon="inbox" drawerOpen={false} onMenu={noop} />);
  assert.match(closed, /data-testid="page-title"[^>]*>Inbox</);
  assert.match(closed, /aria-label="Open menu"[^>]*aria-expanded="false"[^>]*aria-controls="shell-drawer"/);
  const open = renderToStaticMarkup(<PageHeader title="Inbox" icon="inbox" drawerOpen onMenu={noop} />);
  assert.match(open, /aria-label="Close menu"[^>]*aria-expanded="true"/);
});

test("a status is a coloured word plus a dot, pulsing only while running", () => {
  assert.match(renderToStaticMarkup(<StatusWord label="Running" tone="running" />), /class="status-dot" data-pulse="true"/);
  const blocked = renderToStaticMarkup(<StatusWord label="Failed" tone="blocked" />);
  assert.match(blocked, /text-status-bad/);
  assert.doesNotMatch(blocked, /data-pulse/);
});

test("pending chat approvals: a count on Assistant, linking to the chat — not on /chat itself", () => {
  const withApprovals = data({ chatApprovals: { count: 2, href: "/chat?c=c1" } });
  const html = rail({ data: withApprovals });
  assert.match(html, /href="\/chat\?c=c1"/);
  assert.match(html, /aria-label="Assistant — 2 actions waiting for approval"/);
  assert.doesNotMatch(rail({ data: withApprovals, active: "chat" }), /waiting for approval/);
  assert.doesNotMatch(rail({ data: data({ chatApprovals: { count: 0, href: "/chat" } }) }), /waiting for approval/);
});

test("the Inbox badge shows the unread count (opened items stay in the Inbox without nagging)", () => {
  assert.match(rail({ data: data({ inboxUnread: 3 }) }), /aria-label="Inbox — 3 unread"/);
  assert.match(rail({ data: data({ inboxUnread: 0 }) }), /aria-label="Inbox"/);
  // An older server without the field: the total.
  assert.match(rail(), /aria-label="Inbox — 7 need you"/);
});

// --- The "You" menu --------------------------------------------------------------------

const items = (entries: YouMenuEntry[]) => entries.flatMap((e) => (e.kind === "item" ? [e] : []));
const ids = (entries: YouMenuEntry[]) => items(entries).map((e) => e.id);
const railWith = (over: { authEnabled?: boolean; user?: { name: string | null; email: string } | null; health?: { tone: "unknown" | "ok" | "warn" | "bad"; title: string } | null }) =>
  rail({ you: { authEnabled: false, user: null, health: null, docsUrl: "https://example.test/docs/", onHelp: noop, ...over } });

test("the page header no longer renders provider health, Docs, Help or Sign in", () => {
  const html = renderToStaticMarkup(<PageHeader title="Inbox" icon="inbox" drawerOpen={false} onMenu={noop} />);
  assert.doesNotMatch(html, /Provider health|aria-label="Docs"|Help and version|Sign in|href="\/login"/);
  assert.doesNotMatch(html, /<a /);
  // Only the drawer button is left as a control.
  assert.equal(count(html, "<button"), 1);
  // Nothing in the layout feeds the header any more.
  const layout = read("src/app/layout.tsx");
  assert.doesNotMatch(layout, /headerRight|ProviderHealthLink|AboutButton|BookOpen|href="\/login"/);
  assert.doesNotMatch(read("src/components/shell/PageHeader.tsx"), /right\?:/);
});

test("the You menu contains Provider health, Docs, Help and Settings", () => {
  const entries = youMenuEntries({ authEnabled: false, user: null, health: null, docsUrl: "https://example.test/docs/" });
  assert.deepEqual(ids(entries), ["provider-health", "docs", "help", "settings"]);
  const byId = Object.fromEntries(items(entries).map((e) => [e.id, e]));
  assert.equal(byId["provider-health"].href, PROVIDER_HEALTH_HREF);
  assert.equal(YOU_MENU_HEALTH_HREF, PROVIDER_HEALTH_HREF);
  assert.equal(byId.docs.href, "https://example.test/docs/");
  assert.equal(byId.docs.external, true);
  assert.equal(byId.help.action, "help");
  assert.equal(byId.settings.href, "/settings");
  // The trigger is labelled for screen readers.
  assert.match(railWith({}), /data-testid="you-menu-trigger"[^>]*aria-label="You — account and help menu"|aria-label="You — account and help menu"[^>]*data-testid="you-menu-trigger"/);
});

test("Sign in / Sign out and account items appear only when sign-in is on", () => {
  const user = { name: "Joe Cobain", email: "joe@example.com" };
  // Sign-in off: nothing about accounts, even if a session exists.
  for (const u of [null, user]) {
    const off = youMenuEntries({ authEnabled: false, user: u, health: null, docsUrl: "d" });
    assert.ok(!off.some((e) => e.kind === "identity"));
    for (const id of ["sign-in", "sign-out", "account", "security"]) assert.ok(!ids(off).includes(id), id);
    const html = railWith({ authEnabled: false, user: u });
    assert.doesNotMatch(html, /Sign in|Sign out|joe@example\.com|Joe Cobain|>JC</);
    assert.match(html, />You</);
  }
  // Sign-in on and signed in: identity, account items and Sign out.
  const on = youMenuEntries({ authEnabled: true, user, health: null, docsUrl: "d" });
  assert.deepEqual(on[0], { kind: "identity", name: "Joe Cobain", email: "joe@example.com" });
  assert.deepEqual(ids(on), ["account", "security", "provider-health", "docs", "help", "settings", "sign-out"]);
  assert.equal(items(on).find((e) => e.id === "sign-out")?.action, "sign-out");
  const html = railWith({ authEnabled: true, user });
  assert.match(html, />Joe Cobain</);
  assert.match(html, />JC</);
  // Sign-in on, no session: Sign in.
  const signedOut = youMenuEntries({ authEnabled: true, user: null, health: null, docsUrl: "d" });
  assert.ok(ids(signedOut).includes("sign-in"));
  assert.ok(!ids(signedOut).includes("sign-out"));
  assert.equal(items(signedOut).find((e) => e.id === "sign-in")?.href, "/login");
});

test("an unhealthy or rate-limited provider shows on the You item and the menu item", () => {
  assert.equal(youMenuAlert(null), null);
  assert.equal(youMenuAlert({ tone: "ok", title: "All providers healthy" }), null);
  assert.equal(youMenuAlert({ tone: "unknown", title: "?" }), null);
  assert.deepEqual(youMenuAlert({ tone: "bad", title: "1 provider unhealthy" }), { tone: "bad", label: "1 provider unhealthy" });
  assert.equal(youMenuAlert({ tone: "warn", title: "Usage limit reached" })?.tone, "warn");

  const bad = railWith({ health: { tone: "bad", title: "2 providers unhealthy" } });
  assert.match(bad, /data-testid="you-alert" data-tone="bad"/);
  assert.match(bad, /aria-label="You — account and help menu\. 2 providers unhealthy"/);
  assert.doesNotMatch(railWith({ health: { tone: "ok", title: "All providers healthy" } }), /you-alert/);
  assert.doesNotMatch(railWith({}), /you-alert/);
  assert.match(railWith({ health: { tone: "warn", title: "Usage limit reached" } }), /data-tone="warn"/);

  const item = items(youMenuEntries({ authEnabled: false, user: null, health: { tone: "bad", title: "2 providers unhealthy" }, docsUrl: "d" })).find((e) => e.id === "provider-health");
  assert.equal(item?.tone, "bad");
  assert.equal(item?.detail, "2 providers unhealthy");
  assert.equal(item?.ariaLabel, "Provider health: 2 providers unhealthy");
});

test("a healthy Provider health item has no subtitle, but still names its status for screen readers", () => {
  const healthItem = (health: Parameters<typeof youMenuEntries>[0]["health"]) =>
    items(youMenuEntries({ authEnabled: false, user: null, health, docsUrl: "d" })).find((e) => e.id === "provider-health");

  const ok = healthItem({ tone: "ok", title: "All providers healthy" });
  assert.equal(ok?.tone, "ok");
  assert.equal(ok?.detail, undefined);
  assert.equal(ok?.ariaLabel, "Provider health: All providers healthy");

  // Anything the icon alone doesn't explain keeps its subtitle.
  assert.equal(healthItem({ tone: "warn", title: "Usage limit reached" })?.detail, "Usage limit reached");
  assert.equal(healthItem({ tone: "unknown", title: "Provider health unknown" })?.detail, "Provider health unknown");

  // Health checks off: nothing to report either way.
  assert.equal(healthItem(null)?.detail, undefined);
  assert.equal(healthItem(null)?.ariaLabel, undefined);

  assert.match(read("src/components/shell/YouMenu.tsx"), /render=\{link\(e\.href!\)\} aria-label=\{e\.ariaLabel\}/);
});

test("the You menu opens inside the viewport", () => {
  assert.ok(YOU_MENU_POSITION.collisionPadding > 0);
  // Opens to the right of the rail.
  assert.equal(YOU_MENU_POSITION.side, "right");
  const menu = read("src/components/shell/YouMenu.tsx");
  assert.match(menu, /\{\.\.\.YOU_MENU_POSITION\}/);
  assert.match(menu, /max-w-\[calc\(100vw-16px\)\]/);
  // The shared popup forwards the collision padding and caps its height to the space available.
  const dropdown = read("src/components/ui/dropdown-menu.tsx");
  assert.match(dropdown, /collisionPadding=\{collisionPadding\}/);
  assert.match(dropdown, /max-h-\(--available-height\)/);
});
