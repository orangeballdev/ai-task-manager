// The Calm Duet shell's components (src/components/shell/*) rendered to HTML with
// react-dom/server: the icon rail's labels/tooltips and toggle state, the drawer button,
// the sidebar's Inbox badge, Recent rows (status word colour + needs-you dot), the Agents
// empty state and the footer's spend. Behaviour (collapse persistence, the drawer state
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
  monthSpend: 214.8,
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
  for (const label of ["Collapse sidebar", "Home", "Search", "Coding tasks", "Video tasks", "Files", "Skills", "Repositories", "Connectors &amp; Vault", "Settings", "New task"]) {
    assert.match(html, new RegExp(`aria-label="${label}"`), label);
  }
  assert.match(html, /data-tip="Search  ⌘K"/);
  // The Skills item reads just "Skills" (tooltip and label); the route is unchanged.
  assert.match(html, /href="\/skills" aria-label="Skills" data-tip="Skills"/);
  assert.doesNotMatch(html, /Voice/);
  // One icon per enabled workload, opening the board filtered to it; the current one is "on".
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
  assert.match(html, /\$214\.80 this month/);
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
    <Sidebar data={data({ needsYouCount: 0, recent: [] })} active={null} activeTaskId={null} user={null} taskBoardEnabled={false} pendingProposals={0} pendingSuggestions={0} docsUrl="d" />,
  );
  assert.doesNotMatch(html, /href="\/tasks\/kanban"/);
  assert.match(html, /No tasks yet/);
  assert.doesNotMatch(html, /need you/);
  assert.match(html, />You</);
});

test("pending chat approvals: an orange count on Assistant, linking to the chat — not on /chat itself", () => {
  const props = { activeTaskId: null, user: null, taskBoardEnabled: true, pendingProposals: 0, pendingSuggestions: 0, docsUrl: "d" };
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
  const props = { activeTaskId: null, user: null, taskBoardEnabled: false, pendingProposals: 0, pendingSuggestions: 0, docsUrl: "d" } as const;
  const unread = renderToStaticMarkup(<Sidebar data={data({ needsYouCount: 7, inboxUnread: 3 })} active={null} {...props} />);
  assert.match(unread, /aria-label="3 unread"[^>]*>3</);
  const allRead = renderToStaticMarkup(<Sidebar data={data({ needsYouCount: 7, inboxUnread: 0 })} active={null} {...props} />);
  assert.doesNotMatch(allRead, /unread/);
  // An older server without the field: the total, as before.
  const old = renderToStaticMarkup(<Sidebar data={data({ needsYouCount: 7 })} active={null} {...props} />);
  assert.match(old, /aria-label="7 need you"/);
});
