// The Calm Duet shell's pure rules (src/lib/shell.ts): the Recent row status mapping and the
// needs-you dot, collapse persistence, the mobile drawer's state machine, route → header /
// active item, the Home → assistant hand-off and the command palette's filtering.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SIDEBAR_BOOT_SCRIPT,
  SIDEBAR_COLLAPSED_KEY,
  activeNavKey,
  assistantHrefFor,
  assistantMessageFor,
  buildPaletteItems,
  filterPalette,
  finishedChats,
  formatSpend,
  homeModelChoice,
  homePromptFromParams,
  initialsOf,
  isDrawerViewport,
  moveSelection,
  needsUser,
  pageMetaFor,
  readSidebarCollapsed,
  recentRowContext,
  recentRowStatus,
  shellReducer,
  timeAgo,
  writeSidebarCollapsed,
  type ShellLayoutState,
  type ShellTaskInput,
} from "../shell";

const base: ShellTaskInput = { status: "pending", reviewStatus: null, prUrl: null, prUrls: null, isEnabled: true, scheduledFor: null, fileReviews: null };
const t = (over: Partial<ShellTaskInput>): ShellTaskInput => ({ ...base, ...over });
const NOW = new Date("2026-12-21T12:00:00");

// --- Recent row status mapping ---------------------------------------------------------

test("awaiting_approval reads 'Needs you' in orange and gets the blue dot", () => {
  assert.deepEqual(recentRowStatus(t({ status: "awaiting_approval" }), NOW), { label: "Needs you", tone: "needs", needsYou: true });
});

test("running work is green, no dot", () => {
  assert.deepEqual(recentRowStatus(t({ status: "running" }), NOW), { label: "Running", tone: "running", needsYou: false });
  assert.equal(recentRowStatus(t({ status: "installing_tools" }), NOW).tone, "running");
});

test("finished and unreviewed work is 'In review' in violet with the dot", () => {
  const s = recentRowStatus(t({ status: "completed", reviewStatus: "in_review" }), NOW);
  assert.deepEqual(s, { label: "In review", tone: "review", needsYou: true });
});

test("In Review with a per-file review decision no longer needs the user", () => {
  const reviewed = t({ status: "completed", reviewStatus: "in_review", fileReviews: JSON.stringify({ "a.html": { decision: "approved", at: "2026-12-21T10:00:00Z" } }) });
  assert.equal(recentRowStatus(reviewed, NOW).label, "In review");
  assert.equal(needsUser(reviewed), false);
});

test("Done (dragged or no changes to review) is grey with no dot", () => {
  assert.deepEqual(recentRowStatus(t({ status: "completed", reviewStatus: "done" }), NOW), { label: "Done", tone: "muted", needsYou: false });
  assert.deepEqual(recentRowStatus(t({ status: "no_changes" }), NOW), { label: "Done", tone: "muted", needsYou: false });
});

test("failures are red, never with the needs-you dot", () => {
  for (const status of ["failed", "timedout"] as const) {
    assert.deepEqual(recentRowStatus(t({ status }), NOW), { label: "Failed", tone: "blocked", needsYou: false });
  }
});

test("queued, backlog and scheduled tasks are grey", () => {
  assert.deepEqual(recentRowStatus(t({}), NOW), { label: "Queued", tone: "idle", needsYou: false });
  assert.equal(recentRowStatus(t({ isEnabled: false }), NOW).label, "Backlog");
  const later = recentRowStatus(t({ scheduledFor: new Date("2026-12-21T22:00:00") }), NOW);
  assert.deepEqual(later, { label: "Scheduled 22:00", tone: "scheduled", needsYou: false });
  assert.equal(recentRowStatus(t({ scheduledFor: new Date("2026-12-23T09:00:00") }), NOW).label, "Scheduled 23 Dec");
  // A schedule in the past is just queued.
  assert.equal(recentRowStatus(t({ scheduledFor: new Date("2026-12-20T09:00:00") }), NOW).label, "Queued");
});

test("paused/throttled read orange (waiting on a limit), killed is grey", () => {
  assert.equal(recentRowStatus(t({ status: "throttled" }), NOW).tone, "needs");
  assert.equal(recentRowStatus(t({ status: "throttled" }), NOW).needsYou, false);
  assert.deepEqual(recentRowStatus(t({ status: "killed" }), NOW), { label: "Stopped", tone: "muted", needsYou: false });
});

test("a re-queued task that was In Review isn't flagged (columnFor sends it back to To Do)", () => {
  assert.equal(needsUser(t({ status: "pending", reviewStatus: "in_review" })), false);
});

test("the row subtitle is the repo (with +N for more) or the workload", () => {
  assert.equal(recentRowContext({ repos: [{ alias: "whosfreewhen-app" }], workload: "coding" }), "whosfreewhen-app");
  assert.equal(recentRowContext({ repos: [{ alias: "api" }, { alias: "web" }] }), "api +1");
  assert.equal(recentRowContext({ repos: [], workload: "video" }), "video");
  assert.equal(recentRowContext({ repos: [], workload: null }), "coding");
});

// --- Collapse persistence --------------------------------------------------------------

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

test("the collapsed sidebar is remembered in localStorage", () => {
  const storage = memoryStorage();
  assert.equal(readSidebarCollapsed(storage), false);
  writeSidebarCollapsed(storage, true);
  assert.equal(storage.map.get(SIDEBAR_COLLAPSED_KEY), "1");
  assert.equal(readSidebarCollapsed(storage), true);
  writeSidebarCollapsed(storage, false);
  assert.equal(readSidebarCollapsed(storage), false);
});

test("blocked storage (private mode) falls back to expanded and doesn't throw", () => {
  const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.equal(readSidebarCollapsed(throwing), false);
  assert.doesNotThrow(() => writeSidebarCollapsed(throwing, true));
  assert.equal(readSidebarCollapsed(null), false);
});

test("the boot script applies the stored value to <html data-sidebar> before paint", () => {
  const html = { dataset: {} as Record<string, string> };
  const run = (stored: string | null) => {
    html.dataset = {};
    new Function("localStorage", "document", SIDEBAR_BOOT_SCRIPT)({ getItem: () => stored }, { documentElement: html });
    return html.dataset.sidebar;
  };
  assert.equal(run("1"), "collapsed");
  assert.equal(run("0"), undefined);
  assert.equal(run(null), undefined);
});

// --- Drawer behaviour ------------------------------------------------------------------

const closed: ShellLayoutState = { collapsed: false, drawerOpen: false };

test("the drawer is used below 900px only", () => {
  assert.equal(isDrawerViewport(899), true);
  assert.equal(isDrawerViewport(900), false);
});

test("the rail toggle collapses on desktop but opens/closes the drawer on mobile", () => {
  assert.deepEqual(shellReducer(closed, { type: "toggle-sidebar", width: 1280 }), { collapsed: true, drawerOpen: false });
  assert.deepEqual(shellReducer({ collapsed: true, drawerOpen: false }, { type: "toggle-sidebar", width: 1280 }), closed);
  const open = shellReducer(closed, { type: "toggle-sidebar", width: 390 });
  assert.deepEqual(open, { collapsed: false, drawerOpen: true });
  assert.deepEqual(shellReducer(open, { type: "toggle-sidebar", width: 390 }), closed);
});

test("the header menu button toggles the drawer; Esc, the scrim and navigating close it", () => {
  const open = shellReducer(closed, { type: "toggle-drawer" });
  assert.equal(open.drawerOpen, true);
  for (const type of ["escape", "close-drawer", "navigate"] as const) {
    assert.equal(shellReducer(open, { type }).drawerOpen, false, type);
  }
  // Nothing to close: the same state object comes back (no re-render).
  assert.equal(shellReducer(closed, { type: "escape" }), closed);
});

test("the drawer closes when the window grows past the breakpoint, and keeps the collapsed preference", () => {
  const open: ShellLayoutState = { collapsed: true, drawerOpen: true };
  assert.equal(shellReducer(open, { type: "resize", width: 500 }), open);
  assert.deepEqual(shellReducer(open, { type: "resize", width: 1200 }), { collapsed: true, drawerOpen: false });
});

test("restoring the stored preference sets collapsed without touching the drawer", () => {
  assert.deepEqual(shellReducer(closed, { type: "set-collapsed", collapsed: true }), { collapsed: true, drawerOpen: false });
  assert.equal(shellReducer(closed, { type: "set-collapsed", collapsed: false }), closed);
});

// --- Routes ----------------------------------------------------------------------------

test("every existing page gets a header title and icon", () => {
  assert.deepEqual(pageMetaFor("/home"), { title: "New", icon: "new" });
  assert.deepEqual(pageMetaFor("/inbox"), { title: "Inbox", icon: "inbox" });
  assert.deepEqual(pageMetaFor("/tasks"), { title: "Tasks", icon: "tasks" });
  assert.deepEqual(pageMetaFor("/tasks/kanban"), { title: "Tasks", icon: "board" });
  assert.deepEqual(pageMetaFor("/tasks/new"), { title: "New task", icon: "new" });
  assert.deepEqual(pageMetaFor("/tasks/abc123"), { title: "Task", icon: "task" });
  assert.deepEqual(pageMetaFor("/tasks/abc123/edit"), { title: "Task", icon: "task" });
  assert.equal(pageMetaFor("/settings/connectors").title, "Connectors & Vault");
  assert.equal(pageMetaFor("/settings/general").title, "Settings");
  assert.equal(pageMetaFor("/skills").title, "Skills & Voice");
  // The nav's jump entry for the Skills page reads just "Skills".
  assert.equal(buildPaletteItems({ needsYouCount: 0, recent: [], workloads: [], taskBoardEnabled: true, pendingProposals: 0, pendingSuggestions: 0, docsUrl: "d" }).find((i) => i.id === "skills")?.label, "Skills");
  assert.equal(pageMetaFor("/files/xyz").title, "Files");
  assert.equal(pageMetaFor("/repositories/chat").title, "Repositories");
  assert.equal(pageMetaFor("/chat").title, "Assistant");
  assert.equal(pageMetaFor("/suggested-tasks").title, "Suggested tasks");
  assert.equal(pageMetaFor("/suggestions").title, "Suggested rules");
  assert.equal(pageMetaFor("/somewhere-else").title, "Task Manager");
});

test("the active rail/sidebar item follows the route and the board's workload filter", () => {
  assert.equal(activeNavKey("/home"), "new");
  assert.equal(activeNavKey("/inbox"), "inbox");
  assert.equal(activeNavKey("/tasks/kanban"), "tasks");
  assert.equal(activeNavKey("/tasks/kanban", "video"), "workload:video");
  assert.equal(activeNavKey("/settings/connectors"), "connectors");
  assert.equal(activeNavKey("/settings/ai"), "settings");
  assert.equal(activeNavKey("/files"), "files");
  assert.equal(activeNavKey("/tasks/abc"), null);
});

// --- Home → assistant ------------------------------------------------------------------

test("the hero's prompt and chips round-trip through the /chat URL", () => {
  const href = assistantHrefFor({ text: "  Fix the share sheet  ", workload: "coding", repo: "git@github.com:me/app.git" });
  assert.match(href, /^\/chat\?/);
  const params = new URLSearchParams(href.split("?")[1]);
  assert.deepEqual(homePromptFromParams(params), { text: "Fix the share sheet", workload: "coding", repo: "git@github.com:me/app.git", providerId: "", model: "", effort: null });
  assert.equal(homePromptFromParams(new URLSearchParams("c=conv1")), null);
  assert.deepEqual(homePromptFromParams(new URLSearchParams("q=hi")), { text: "hi", workload: null, repo: null, providerId: "", model: "", effort: null });
});

test("the composer's provider, model and effort round-trip through the /chat URL", () => {
  const href = assistantHrefFor({ text: "Plan the release", providerId: "prov_1", model: "claude-sonnet-5-5", effort: "high" });
  const params = new URLSearchParams(href.split("?")[1]);
  assert.equal(params.get("provider"), "prov_1");
  assert.equal(params.get("model"), "claude-sonnet-5-5");
  assert.equal(params.get("effort"), "high");
  assert.deepEqual(homePromptFromParams(params), { text: "Plan the release", workload: null, repo: null, providerId: "prov_1", model: "claude-sonnet-5-5", effort: "high" });
  assert.deepEqual(homeModelChoice(params), { providerId: "prov_1", model: "claude-sonnet-5-5", effort: "high" });
  // Automatic provider / default model aren't written: the chat's own defaults apply.
  assert.equal(assistantHrefFor({ text: "Hi", providerId: "", model: "", effort: null }), "/chat?q=Hi");
  // A bad effort in a hand-edited URL is dropped, not passed on.
  assert.deepEqual(homeModelChoice(new URLSearchParams("q=hi&effort=turbo")), { providerId: "", model: "", effort: null });
});

test("the first chat message carries the chosen chips as context lines", () => {
  const msg = assistantMessageFor({ text: "Fix the share sheet", workload: "coding", repo: "git@github.com:me/app.git" }, { workload: "Coding", repo: "app" });
  assert.equal(msg, "Fix the share sheet\n\nWorkload: Coding (coding)\nRepository: app (git@github.com:me/app.git)\n\nTurn this into tasks on the board.");
  assert.equal(assistantMessageFor({ text: "Just this" }), "Just this");
});

// --- Command palette -------------------------------------------------------------------

test("the palette lists pages, workloads, recent tasks and actions, and filters on every term", () => {
  const items = buildPaletteItems({
    needsYouCount: 3,
    recent: [{ id: "t1", title: "Fix flaky checkout test", workload: "coding", status: "running", statusLabel: "Running", tone: "running", needsYou: false, context: "shop-web", contextIsRepo: true, updatedAt: NOW.toISOString() }],
    workloads: [{ id: "coding", label: "Coding", icon: "Code2" }, { id: "video", label: "Video", icon: "Clapperboard" }],
    taskBoardEnabled: true,
    docsUrl: "https://example.test/docs/",
  });
  assert.equal(items.find((i) => i.id === "inbox")?.hint, "3 need you");
  assert.equal(items.find((i) => i.id === "wl:video")?.href, "/tasks/kanban?workload=video");
  assert.equal(items.find((i) => i.id === "recent:t1")?.href, "/tasks/t1");
  assert.equal(items.find((i) => i.id === "agents")?.href, "/agents");
  assert.ok(items.some((i) => i.group === "Actions" && i.href === "/tasks/new"));
  assert.ok(!items.some((i) => i.id === "suggestions"), "suggested rules only appear when some are pending");

  assert.deepEqual(filterPalette(items, "flaky shop").map((i) => i.id), ["recent:t1"]);
  assert.deepEqual(filterPalette(items, "KANBAN").map((i) => i.id), ["tasks"]);
  assert.equal(filterPalette(items, "").length, items.length);
});

test("keyboard selection wraps around", () => {
  assert.equal(moveSelection(-1, 1, 3), 0);
  assert.equal(moveSelection(-1, -1, 3), 2);
  assert.equal(moveSelection(2, 1, 3), 0);
  assert.equal(moveSelection(0, -1, 3), 2);
  assert.equal(moveSelection(0, 1, 0), -1);
});

// --- Formatting ------------------------------------------------------------------------

test("relative time, spend and initials", () => {
  assert.equal(timeAgo(new Date(NOW.getTime() - 20_000), NOW), "just now");
  assert.equal(timeAgo(new Date(NOW.getTime() - 2 * 60_000), NOW), "2 min ago");
  assert.equal(timeAgo(new Date(NOW.getTime() - 14 * 3600_000), NOW), "14 hr ago");
  assert.equal(timeAgo(new Date(NOW.getTime() - 24 * 3600_000), NOW), "1 day ago");
  assert.equal(timeAgo(new Date(NOW.getTime() - 3 * 86400_000).toISOString(), NOW), "3 days ago");
  assert.equal(formatSpend(214.8), "$214.80");
  assert.equal(formatSpend(0), "$0.00");
  assert.equal(initialsOf("Joe Cobain"), "JC");
  assert.equal(initialsOf(null, "joe@example.com"), "JE");
  assert.equal(initialsOf(""), "?");
});

// --- Chat replies finishing while the user is elsewhere ---------------------------------

test("finishedChats: replies that were running and aren't any more, except the one open on /chat", () => {
  const a = { id: "a", title: "Plan the release" };
  const b = { id: "b", title: "Rename files" };
  assert.deepEqual(finishedChats([a, b], [b]), [a]);
  assert.deepEqual(finishedChats([a, b], []), [a, b]);
  assert.deepEqual(finishedChats([a, b], [], "a"), [b]);
  assert.deepEqual(finishedChats([], [a]), []);
  assert.deepEqual(finishedChats(undefined, []), []);
  // An older server that doesn't say: nothing is announced.
  assert.deepEqual(finishedChats([a], undefined), []);
});
