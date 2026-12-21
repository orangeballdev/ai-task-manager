// The Calm Duet shell's components (src/components/shell/*) rendered to HTML with
// react-dom/server: the icon rail's labels/tooltips and toggle state, the drawer button,
// the sidebar's Inbox badge, Recent rows (status word colour + needs-you dot), the Agents
// empty state, the "You" menu (provider health, Docs, Help; sign-in items only when sign-in
// is on; the unhealthy-provider dot; staying inside the viewport) and the header without
// those controls. Behaviour (collapse persistence, the drawer state
// machine, the status mapping) is covered by shell.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { IconRail } from "@/components/shell/IconRail";
import { PageHeader } from "@/components/shell/PageHeader";
import { Sidebar } from "@/components/shell/Sidebar";
import { RecentTaskRow } from "@/components/shell/RecentTaskRow";
import { AgentsSection } from "@/components/shell/AgentsSection";
import { StatusWord } from "@/components/shell/StatusWord";
import type { ShellData, ShellTask } from "@/lib/shell";
import { readFileSync } from "node:fs";
import path from "node:path";
import { YOU_MENU_HEALTH_HREF, YOU_MENU_POSITION, youMenuAlert, youMenuEntries, type YouMenuEntry } from "@/lib/you-menu";
import { PROVIDER_HEALTH_HREF } from "@/lib/provider-health-view";

const root = path.resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
/** The props the sidebar needs for the You menu (sign-in off, health checks off). */
const youProps = { authEnabled: false, health: null, onHelp: () => {} } as const;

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

test("the icon rail labels every icon-only item and gives it a tooltip", () => {
  const html = renderToStaticMarkup(
    <IconRail active="workload:video" workloads={data().workloads} collapsed={false} drawerOpen={false} onToggleSidebar={noop} onSearch={noop} />,
  );
  for (const label of ["Collapse sidebar", "Home", "Search", "Task board", "Coding tasks", "Video tasks", "Files", "Skills", "Repositories", "Connectors &amp; Vault", "Settings", "New task"]) {
    assert.match(html, new RegExp(`aria-label="${label}"`), label);
  }
  assert.match(html, /data-tip="Search  ⌘K"/);
  // The Skills item reads just "Skills" (tooltip and label); the route is unchanged.
  assert.match(html, /href="\/skills" aria-label="Skills" data-tip="Skills"/);
  assert.doesNotMatch(html, /Voice/);
  // One icon per enabled workload, opening the board filtered to it; the current one is "on".
  // The Task board sits on the rail (the list when the board is off).
  assert.match(html, /href="\/tasks\/kanban" aria-label="Task board" data-tip="Task board"/);
  const noBoard = renderToStaticMarkup(<IconRail active={null} workloads={[]} collapsed={false} drawerOpen={false} onToggleSidebar={noop} onSearch={noop} taskBoardEnabled={false} />);
  assert.match(noBoard, /href="\/tasks" aria-label="Tasks"/);
  assert.match(html, /href="\/tasks\/kanban\?workload=coding"/);
  assert.match(html, /href="\/tasks\/kanban\?workload=video"[^>]*aria-current="page"/);
  assert.equal(count(html, 'aria-current="page"'), 1);
  assert.match(html, /aria-pressed="false"/);
});

test("the rail toggle says what it will do: expand when collapsed, close when the drawer is open", () => {
  const collapsed = renderToStaticMarkup(<IconRail active={null} workloads={[]} collapsed drawerOpen={false} onToggleSidebar={noop} onSearch={noop} />);
  assert.match(collapsed, /aria-label="Expand sidebar"/);
  assert.match(collapsed, /aria-pressed="true"/);
  assert.doesNotMatch(collapsed, /workload=/);
  const drawer = renderToStaticMarkup(<IconRail active={null} workloads={[]} collapsed={false} drawerOpen onToggleSidebar={noop} onSearch={noop} />);
  assert.match(drawer, /aria-label="Close menu"/);
});

test("the page header shows the title and a drawer button wired to the drawer", () => {
  const closed = renderToStaticMarkup(<PageHeader title="Inbox" icon="inbox" drawerOpen={false} onMenu={noop} />);
  assert.match(closed, /data-testid="page-title"[^>]*>Inbox</);
  assert.match(closed, /aria-label="Open menu"[^>]*aria-expanded="false"[^>]*aria-controls="shell-drawer"/);
  const open = renderToStaticMarkup(<PageHeader title="Inbox" icon="inbox" drawerOpen onMenu={noop} />);
  assert.match(open, /aria-label="Close menu"[^>]*aria-expanded="true"/);
});

test("a Recent row: truncated title, coloured status word, context, and the needs-you dot", () => {
  const html = renderToStaticMarkup(<RecentTaskRow task={row()} />);
  assert.match(html, /href="\/tasks\/t1"/);
  assert.match(html, /class="block truncate[^"]*"/);
  assert.match(html, /class="text-status-needs" data-tone="needs">Needs you</);
  assert.match(html, /font-mono[^>]*>whosfreewhen-app</);
  assert.equal(count(html, 'data-testid="needs-you-dot"'), 1);

  const running = renderToStaticMarkup(<RecentTaskRow task={row({ statusLabel: "Running", tone: "running", needsYou: false, context: "design", contextIsRepo: false })} />);
  assert.match(running, /class="text-status-ok" data-tone="running">Running</);
  assert.doesNotMatch(running, /needs-you-dot/);
  assert.doesNotMatch(running, /font-mono/);

  const review = renderToStaticMarkup(<RecentTaskRow task={row({ statusLabel: "In review", tone: "review" })} />);
  assert.match(review, /text-status-review/);
});

test("a status is a coloured word plus a dot, pulsing only while running", () => {
  assert.match(renderToStaticMarkup(<StatusWord label="Running" tone="running" />), /class="status-dot" data-pulse="true"/);
  const blocked = renderToStaticMarkup(<StatusWord label="Failed" tone="blocked" />);
  assert.match(blocked, /text-status-bad/);
  assert.doesNotMatch(blocked, /data-pulse/);
});

test("the Agents section renders an empty state until the Agent feature fills it", () => {
  const empty = renderToStaticMarkup(<AgentsSection agents={[]} />);
  assert.match(empty, /data-testid="agents-empty"/);
  assert.match(empty, /New agent/);
  assert.match(empty, /aria-label="Search agents"[^>]*aria-disabled="true"/);

  const filled = renderToStaticMarkup(
    <AgentsSection
      agents={[{ id: "a1", name: "Obi Developer", href: "/agents/a1", initials: "OD", avatarBg: "#d9e6ff", avatarFg: "#2c4f9e", statusLabel: "Working", tone: "running", detail: "reviewing PR #412", needsYou: false }]}
      listHref="/agents"
      onCreate={noop}
    />,
  );
  assert.doesNotMatch(filled, /agents-empty/);
  assert.match(filled, /Obi Developer/);
  assert.match(filled, /reviewing PR #412/);
  assert.match(filled, /href="\/agents"/);
});

test("the sidebar: Inbox badge, Tasks count, Recent rows, Show all, and the footer's spend", () => {
  const html = renderToStaticMarkup(
    <Sidebar
      data={data()}
      active="inbox"
      activeTaskId="t2"
      user={{ name: "Joe Cobain", email: "joe@example.com" }}
      {...youProps}
      authEnabled
      taskBoardEnabled
      pendingProposals={0}
      pendingSuggestions={2}
      docsUrl="https://example.test/docs/"
    />,
  );
  assert.match(html, /href="\/inbox"[^>]*aria-current="page"/);
  assert.match(html, /aria-label="7 need you"[^>]*>7</);
  assert.match(html, /href="\/tasks\/kanban"/);
  assert.match(html, /aria-label="38 tasks"/);
  assert.match(html, /href="\/home"/);
  assert.equal(count(html, 'data-testid="recent-row"'), 2);
  // The task being viewed is highlighted; only rows that need the user get the dot.
  assert.match(html, /href="\/tasks\/t2"[^>]*aria-current="page"/);
  assert.equal(count(html, 'data-testid="needs-you-dot"'), 1);
  assert.match(html, />Show all</);
  // No monthly spend in the nav.
  assert.doesNotMatch(html, /this month|month-spend/);
  assert.match(html, />Joe Cobain</);
  assert.match(html, />JC</);
  // The footer keeps the Settings gear; the "Create issue" / feedback button is gone.
  assert.match(html, /href="\/settings" aria-label="Settings"/);
  assert.doesNotMatch(html, /Send feedback|Create issue|issues\/new/);
  assert.match(html, /aria-label="Workspace menu"/);
  // Pending rule suggestions get their own nav item, proposals (0) don't.
  assert.match(html, /href="\/suggestions"/);
  assert.doesNotMatch(html, /href="\/suggested-tasks"/);
  assert.match(html, /data-testid="agents-empty"/);
  // The Agents section links to the Agents page and its create form.
  assert.match(html, /href="\/agents\?new=1"/);
});

test("without a board, Tasks links to the list; without sign-in the footer still names the user", () => {
  const html = renderToStaticMarkup(
    <Sidebar data={data({ needsYouCount: 0, recent: [] })} active={null} activeTaskId={null} user={null} {...youProps} taskBoardEnabled={false} pendingProposals={0} pendingSuggestions={0} docsUrl="d" />,
  );
  assert.doesNotMatch(html, /href="\/tasks\/kanban"/);
  assert.match(html, /No tasks yet/);
  assert.doesNotMatch(html, /need you/);
  assert.match(html, />You</);
});

test("pending chat approvals: an orange count on Assistant, linking to the chat — not on /chat itself", () => {
  const props = { activeTaskId: null, user: null, ...youProps, taskBoardEnabled: true, pendingProposals: 0, pendingSuggestions: 0, docsUrl: "d" };
  const withApprovals = data({ chatApprovals: { count: 2, href: "/chat?c=c1" } });
  const html = renderToStaticMarkup(<Sidebar data={withApprovals} active="inbox" {...props} />);
  assert.match(html, /href="\/chat\?c=c1"/);
  assert.match(html, /aria-label="2 actions waiting for your approval"[^>]*>2</);
  const onChat = renderToStaticMarkup(<Sidebar data={withApprovals} active="chat" {...props} />);
  assert.doesNotMatch(onChat, /actions waiting for your approval/);
  const none = renderToStaticMarkup(<Sidebar data={data({ chatApprovals: { count: 0, href: "/chat" } })} active="inbox" {...props} />);
  assert.doesNotMatch(none, /waiting for your approval/);

  // Collapsed sidebar: the rail shows it instead; expanded, the sidebar does.
  const rail = (collapsed: boolean, active: string | null = null) =>
    renderToStaticMarkup(<IconRail active={active} workloads={[]} collapsed={collapsed} drawerOpen={false} onToggleSidebar={noop} onSearch={noop} chatApprovals={{ count: 2, href: "/chat?c=c1" }} />);
  assert.match(rail(true), /data-testid="rail-chat-approvals"/);
  assert.match(rail(true), /aria-label="Assistant — 2 actions waiting for your approval"/);
  assert.doesNotMatch(rail(false), /rail-chat-approvals/);
  assert.doesNotMatch(rail(true, "chat"), /rail-chat-approvals/);
});

test("the Inbox badge shows the unread count (opened items stay in the Inbox without nagging)", () => {
  const props = { activeTaskId: null, user: null, ...youProps, taskBoardEnabled: false, pendingProposals: 0, pendingSuggestions: 0, docsUrl: "d" } as const;
  const unread = renderToStaticMarkup(<Sidebar data={data({ needsYouCount: 7, inboxUnread: 3 })} active={null} {...props} />);
  assert.match(unread, /aria-label="3 unread"[^>]*>3</);
  const allRead = renderToStaticMarkup(<Sidebar data={data({ needsYouCount: 7, inboxUnread: 0 })} active={null} {...props} />);
  assert.doesNotMatch(allRead, /unread/);
  // An older server without the field: the total, as before.
  const old = renderToStaticMarkup(<Sidebar data={data({ needsYouCount: 7 })} active={null} {...props} />);
  assert.match(old, /aria-label="7 need you"/);
});

// --- The "You" menu --------------------------------------------------------------------

const items = (entries: YouMenuEntry[]) => entries.flatMap((e) => (e.kind === "item" ? [e] : []));
const ids = (entries: YouMenuEntry[]) => items(entries).map((e) => e.id);
const sidebarWith = (over: { authEnabled?: boolean; user?: { name: string | null; email: string } | null; health?: { tone: "unknown" | "ok" | "warn" | "bad"; title: string } | null }) =>
  renderToStaticMarkup(
    <Sidebar
      data={data()}
      active={null}
      activeTaskId={null}
      user={over.user ?? null}
      authEnabled={over.authEnabled ?? false}
      health={over.health ?? null}
      onHelp={noop}
      taskBoardEnabled
      pendingProposals={0}
      pendingSuggestions={0}
      docsUrl="https://example.test/docs/"
    />,
  );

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
  // The footer's trigger is labelled for screen readers.
  assert.match(sidebarWith({}), /data-testid="you-menu-trigger"[^>]*aria-label="You — account and help menu"|aria-label="You — account and help menu"[^>]*data-testid="you-menu-trigger"/);
});

test("Sign in / Sign out and account items appear only when sign-in is on", () => {
  const user = { name: "Joe Cobain", email: "joe@example.com" };
  // Sign-in off: nothing about accounts, even if a session exists.
  for (const u of [null, user]) {
    const off = youMenuEntries({ authEnabled: false, user: u, health: null, docsUrl: "d" });
    assert.ok(!off.some((e) => e.kind === "identity"));
    for (const id of ["sign-in", "sign-out", "account", "security"]) assert.ok(!ids(off).includes(id), id);
    const html = sidebarWith({ authEnabled: false, user: u });
    assert.doesNotMatch(html, /Sign in|Sign out|joe@example\.com|Joe Cobain|>JC</);
    assert.match(html, />You</);
  }
  // Sign-in on and signed in: identity, account items and Sign out.
  const on = youMenuEntries({ authEnabled: true, user, health: null, docsUrl: "d" });
  assert.deepEqual(on[0], { kind: "identity", name: "Joe Cobain", email: "joe@example.com" });
  assert.deepEqual(ids(on), ["account", "security", "provider-health", "docs", "help", "settings", "sign-out"]);
  assert.equal(items(on).find((e) => e.id === "sign-out")?.action, "sign-out");
  const html = sidebarWith({ authEnabled: true, user });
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

  const bad = sidebarWith({ health: { tone: "bad", title: "2 providers unhealthy" } });
  assert.match(bad, /data-testid="you-alert" data-tone="bad"/);
  assert.match(bad, /aria-label="You — account and help menu\. 2 providers unhealthy"/);
  assert.doesNotMatch(sidebarWith({ health: { tone: "ok", title: "All providers healthy" } }), /you-alert/);
  assert.doesNotMatch(sidebarWith({}), /you-alert/);
  assert.match(sidebarWith({ health: { tone: "warn", title: "Usage limit reached" } }), /data-tone="warn"/);

  const item = items(youMenuEntries({ authEnabled: false, user: null, health: { tone: "bad", title: "2 providers unhealthy" }, docsUrl: "d" })).find((e) => e.id === "provider-health");
  assert.equal(item?.tone, "bad");
  assert.equal(item?.detail, "2 providers unhealthy");

  // Collapsed sidebar: the You menu (and its dot) sits at the foot of the rail instead.
  const you = { authEnabled: false, user: null, health: { tone: "bad" as const, title: "1 provider unhealthy" }, docsUrl: "d", onHelp: noop };
  const rail = (collapsed: boolean, drawerOpen = false) =>
    renderToStaticMarkup(<IconRail active={null} workloads={[]} collapsed={collapsed} drawerOpen={drawerOpen} onToggleSidebar={noop} onSearch={noop} you={you} />);
  assert.match(rail(true), /data-testid="rail-you"/);
  assert.match(rail(true), /data-testid="you-alert" data-tone="bad"/);
  assert.doesNotMatch(rail(false), /rail-you/);
  // The mobile drawer shows the sidebar footer, so the rail doesn't repeat it.
  assert.doesNotMatch(rail(true, true), /rail-you/);
});

test("the You menu opens inside the viewport", () => {
  for (const variant of ["sidebar", "rail"] as const) {
    assert.ok(YOU_MENU_POSITION[variant].collisionPadding > 0, variant);
  }
  // Opens upwards from the footer, and to the right of the rail.
  assert.equal(YOU_MENU_POSITION.sidebar.side, "top");
  assert.equal(YOU_MENU_POSITION.rail.side, "right");
  const menu = read("src/components/shell/YouMenu.tsx");
  assert.match(menu, /\{\.\.\.YOU_MENU_POSITION\[variant\]\}/);
  assert.match(menu, /max-w-\[calc\(100vw-16px\)\]/);
  // The shared popup forwards the collision padding and caps its height to the space available.
  const dropdown = read("src/components/ui/dropdown-menu.tsx");
  assert.match(dropdown, /collisionPadding=\{collisionPadding\}/);
  assert.match(dropdown, /max-h-\(--available-height\)/);
});
