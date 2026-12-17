// Agent-team management through both entry points that share src/lib/team-service.ts —
// the MCP team tools (through the real JSON-RPC dispatcher) and the public /api/v1/teams
// routes (API-key auth) — plus the pure request parsers, against a throwaway database.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";
import { handleMcpMessage, type McpServerConfig } from "../mcp/protocol";

const tmp = createTempDatabase("ctm-team-service-");

type Service = typeof import("../team-service");
let service: Service;
let v1Teams: typeof import("../../app/api/v1/teams/route");
let v1Team: typeof import("../../app/api/v1/teams/[id]/route");
let v1Members: typeof import("../../app/api/v1/teams/[id]/members/route");
let v1Member: typeof import("../../app/api/v1/teams/[id]/members/[memberId]/route");
let v1Reorder: typeof import("../../app/api/v1/teams/[id]/members/reorder/route");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;
let NextRequestCtor: typeof import("next/server").NextRequest;
let apiKey: string;
let config: McpServerConfig<unknown>;
let nextId = 1;

function req(url: string, method = "GET", body?: unknown, key: string | null = apiKey) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (key) headers.authorization = `Bearer ${key}`;
  return new NextRequestCtor(`http://localhost${url}`, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}
const params = <T,>(p: T) => ({ params: Promise.resolve(p) });

async function call(name: string, args: Record<string, unknown>, access: "read" | "write" = "write") {
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
    config,
    { access, ctx: {} },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (res as any).result ?? (res as any).error;
  const text: string = result.content?.[0]?.text ?? result.message ?? "";
  let data: unknown = result.structuredContent;
  if (data === undefined) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { isError: Boolean(result.isError) || "code" in result, data: data as any, text };
}

const PIPELINE = [
  { name: "Selects", instructions: "Pick the best takes.", requiresApproval: true },
  { name: "Editor", instructions: "Cut the timeline." },
  { name: "Grader", instructions: "Colour grade." },
];

before(async () => {
  NextRequestCtor = (await import("next/server")).NextRequest;
  service = await import("../team-service");
  v1Teams = await import("../../app/api/v1/teams/route");
  v1Team = await import("../../app/api/v1/teams/[id]/route");
  v1Members = await import("../../app/api/v1/teams/[id]/members/route");
  v1Member = await import("../../app/api/v1/teams/[id]/members/[memberId]/route");
  v1Reorder = await import("../../app/api/v1/teams/[id]/members/reorder/route");
  prisma = (await import("../db")).prisma;
  const { generateApiKey } = await import("../api-keys");
  const key = generateApiKey();
  apiKey = key.key;
  await prisma.apiKey.create({ data: { name: "test", keyHash: key.keyHash, keyPrefix: key.keyPrefix } });
  const { MCP_TOOLS } = await import("../mcp/tools");
  config = { tools: MCP_TOOLS as unknown as McpServerConfig<unknown>["tools"], instructions: "test" };
});

beforeEach(async () => {
  await prisma.task.deleteMany({});
  await prisma.team.deleteMany({});
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("team-service parsers", () => {
  it("parses a create body with ordered members and defaults", () => {
    const r = service.parseCreateTeamInput({ name: "  Video  ", workload: "video", members: PIPELINE });
    assert.ok(r.ok);
    assert.equal(r.value.name, "Video");
    assert.equal(r.value.isDefault, false);
    assert.deepEqual(r.value.members.map((m) => [m.name, m.requiresApproval]), [["Selects", true], ["Editor", false], ["Grader", false]]);
  });

  it("rejects bad input with a clear message", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{}, /name is required/],
      [{ name: "x", workload: "cooking" }, /Unknown workload 'cooking'.*video/],
      [{ name: "x", isDefault: "yes" }, /isDefault must be true or false/],
      [{ name: "x", members: "Planner" }, /members must be an array/],
      [{ name: "x", members: [{ instructions: "no name" }] }, /members\[0\]\.name is required/],
      [{ name: "x", members: [{ name: "a", requiresApproval: "true" }] }, /members\[0\]\.requiresApproval/],
    ];
    for (const [body, re] of cases) {
      const r = service.parseCreateTeamInput(body);
      assert.equal(r.ok, false, JSON.stringify(body));
      if (!r.ok) assert.match(r.message, re);
    }
  });

  it("treats null/\"\" workload on update as any workload and omitted as unchanged", () => {
    const cleared = service.parseUpdateTeamInput({ workload: null });
    assert.ok(cleared.ok);
    assert.equal(cleared.value.workload, null);
    const empty = service.parseUpdateTeamInput({ workload: "" });
    assert.ok(empty.ok && empty.value.workload === null);
    const untouched = service.parseUpdateTeamInput({ name: "New" });
    assert.ok(untouched.ok && untouched.value.workload === undefined && untouched.value.isDefault === undefined);
    assert.equal(service.parseUpdateTeamInput({ name: "  " }).ok, false);
  });

  it("requires a reorder to name every member exactly once", () => {
    assert.deepEqual(service.parseReorderInput(["b", "a"], ["a", "b"]), { ok: true, value: ["b", "a"] });
    for (const [ids, re] of [
      ["a", /must be an array/],
      [["a", "a"], /more than once/],
      [["a"], /missing: b/],
      [["a", "b", "z"], /Not members of this team: z/],
    ] as const) {
      const r = service.parseReorderInput(ids, ["a", "b"]);
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.message, re);
    }
  });
});

describe("stage effort and model tier", () => {
  it("leaves both unset (inherit) by default and accepts every level / tier", () => {
    const r = service.parseMemberInput({ name: "Prep" });
    assert.ok(r.ok);
    assert.equal(r.value.effort, null);
    assert.equal(r.value.modelTier, null);
    const set = service.parseMemberInput({ name: "Prep", effort: "LOW", modelTier: "fast" });
    assert.ok(set.ok && set.value.effort === "low" && set.value.modelTier === "fast");
    const smart = service.parseMemberInput({ name: "Plan", effort: "smart", modelTier: "strong" });
    assert.ok(smart.ok && smart.value.effort === "smart" && smart.value.modelTier === "strong");
  });

  it("distinguishes unchanged (omitted) from inherit (null / \"\" / \"inherit\") on update", () => {
    const omitted = service.parseUpdateMemberInput({ name: "X" });
    assert.ok(omitted.ok && omitted.value.effort === undefined && omitted.value.modelTier === undefined);
    for (const v of [null, "", "inherit"]) {
      const cleared = service.parseUpdateMemberInput({ effort: v, modelTier: v });
      assert.ok(cleared.ok && cleared.value.effort === null && cleared.value.modelTier === null, String(v));
    }
  });

  it("never accepts a provider-specific model id as a tier", () => {
    for (const bad of ["claude-opus-5-5", "gpt-5.6-sol", "light", 3]) {
      const r = service.parseMemberInput({ name: "x", modelTier: bad });
      assert.equal(r.ok, false, String(bad));
      if (!r.ok) assert.match(r.message, /modelTier must be one of fast, balanced, strong/);
    }
    const effort = service.parseCreateTeamInput({ name: "x", members: [{ name: "a", effort: "turbo" }] });
    assert.equal(effort.ok, false);
    if (!effort.ok) assert.match(effort.message, /members\[0\]\.effort must be one of low, medium, high, xhigh, max, smart/);
  });

  it("round-trips through create_team, add/update_team_member, get_team and list_teams", async () => {
    const created = await call("create_team", {
      name: "Blaise and Joe vlog edit",
      members: [
        { name: "Prep", instructions: "ffmpeg proxies, transcription", effort: "low", modelTier: "fast" },
        { name: "Story", instructions: "Plan the cut", modelTier: "strong" },
        { name: "Editor" },
      ],
    });
    assert.equal(created.isError, false, created.text);
    const team = created.data.team;
    assert.deepEqual(
      team.members.map((m: { effort: string | null; modelTier: string | null }) => [m.effort, m.modelTier]),
      [["low", "fast"], [null, "strong"], [null, null]],
    );
    const added = await call("add_team_member", { teamId: team.id, name: "QC", effort: "high", modelTier: "balanced" });
    assert.equal(added.isError, false, added.text);
    assert.deepEqual([added.data.member.effort, added.data.member.modelTier], ["high", "balanced"]);

    const editor = team.members[2];
    const upd = await call("update_team_member", { teamId: team.id, memberId: editor.id, effort: "max", modelTier: "balanced" });
    assert.equal(upd.isError, false, upd.text);
    assert.deepEqual([upd.data.member.effort, upd.data.member.modelTier], ["max", "balanced"]);
    // Other fields left alone; "" resets to inherit.
    const reset = await call("update_team_member", { teamId: team.id, memberId: editor.id, effort: "" });
    assert.deepEqual([reset.data.member.effort, reset.data.member.modelTier], [null, "balanced"]);

    const got = await call("get_team", { id: team.id }, "read");
    assert.deepEqual([got.data.team.members[0].effort, got.data.team.members[0].modelTier], ["low", "fast"]);
    const listed = await call("list_teams", {}, "read");
    const prep = listed.data.teams[0].members[0];
    assert.deepEqual([prep.effort, prep.modelTier], ["low", "fast"]);
    // An inheriting member doesn't list the fields at all.
    assert.equal("effort" in listed.data.teams[0].members[1], false);

    const bad = await call("update_team_member", { teamId: team.id, memberId: editor.id, modelTier: "claude-haiku-5-5" });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /never store a model id/);
  });
});

describe("MCP team tools", () => {
  it("are registered once each, with write tools hidden from read-only tokens", async () => {
    const names = config.tools.map((t) => t.name);
    const all = ["list_teams", "get_team", "create_team", "update_team", "delete_team", "add_team_member", "update_team_member", "remove_team_member", "reorder_team_members"];
    for (const n of all) assert.ok(names.includes(n), n);
    assert.equal(new Set(names).size, names.length, "no duplicate tool names");
    const res = await handleMcpMessage({ jsonrpc: "2.0", id: 0, method: "tools/list" }, config, { access: "read", ctx: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readNames = (res as any).result.tools.map((t: { name: string }) => t.name);
    assert.ok(readNames.includes("get_team"));
    assert.ok(!readNames.includes("create_team"));
    const denied = await call("create_team", { name: "x" }, "read");
    assert.equal(denied.isError, true);
    assert.equal(await prisma.team.count(), 0);
  });

  it("creates a video team with three ordered stages, edits, reorders and deletes it", async () => {
    const created = await call("create_team", { name: "Video pipeline", workload: "video", members: PIPELINE });
    assert.equal(created.isError, false, created.text);
    const team = created.data.team;
    assert.equal(team.workload, "video");
    assert.deepEqual(team.members.map((m: { name: string; position: number }) => [m.name, m.position]), [["Selects", 0], ["Editor", 1], ["Grader", 2]]);
    assert.deepEqual(team.members.map((m: { requiresApproval: boolean }) => m.requiresApproval), [true, false, false]);

    // list_teams has member ids; get_team has the full instructions.
    const long = "x".repeat(800);
    const [selects, editor, grader] = team.members;
    const edited = await call("update_team_member", { teamId: team.id, memberId: editor.id, instructions: long });
    assert.equal(edited.isError, false, edited.text);
    assert.equal(edited.data.member.name, "Editor");
    const listed = await call("list_teams", {}, "read");
    assert.equal(listed.data.teams[0].members[1].id, editor.id);
    assert.ok(listed.data.teams[0].members[1].instructions.length < long.length);
    const got = await call("get_team", { id: team.id }, "read");
    assert.equal(got.data.team.members[1].instructions, long);

    const reordered = await call("reorder_team_members", { teamId: team.id, memberIds: [grader.id, selects.id, editor.id] });
    assert.equal(reordered.isError, false, reordered.text);
    assert.deepEqual(reordered.data.team.members.map((m: { name: string }) => m.name), ["Grader", "Selects", "Editor"]);
    assert.deepEqual(reordered.data.team.members.map((m: { position: number }) => m.position), [0, 1, 2]);
    const partial = await call("reorder_team_members", { teamId: team.id, memberIds: [grader.id] });
    assert.equal(partial.isError, true);
    assert.match(partial.text, /must list every member/);

    const deleted = await call("delete_team", { id: team.id });
    assert.equal(deleted.isError, false, deleted.text);
    assert.equal(deleted.data.deleted, true);
    assert.equal(await prisma.team.count(), 0);
    assert.equal(await prisma.teamMember.count(), 0);
  });

  it("validates the workload and reports unknown ids with a hint", async () => {
    const bad = await call("create_team", { name: "x", workload: "cooking" });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /Unknown workload 'cooking'/);
    const missing = await call("update_team", { id: "nope", name: "y" });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /No team found.*list_teams/);
  });

  it("updates name, workload and the default flag", async () => {
    const a = (await call("create_team", { name: "A", isDefault: true })).data.team;
    const b = (await call("create_team", { name: "B", workload: "video" })).data.team;
    const updated = await call("update_team", { id: b.id, name: "B2", workload: null, isDefault: true });
    assert.equal(updated.isError, false, updated.text);
    assert.deepEqual([updated.data.team.name, updated.data.team.workload, updated.data.team.isDefault], ["B2", null, true]);
    assert.equal((await prisma.team.findUnique({ where: { id: a.id } })).isDefault, false, "only one default");
    const unset = await call("update_team", { id: b.id, isDefault: false });
    assert.equal(unset.data.team.isDefault, false);
  });

  it("adds a member at the end and removes one, closing the gap", async () => {
    const team = (await call("create_team", { name: "T", members: PIPELINE })).data.team;
    const added = await call("add_team_member", { teamId: team.id, name: "QC", requiresApproval: true });
    assert.equal(added.isError, false, added.text);
    assert.equal(added.data.member.position, 3);
    assert.equal(added.data.member.requiresApproval, true);
    const removed = await call("remove_team_member", { teamId: team.id, memberId: team.members[0].id });
    assert.equal(removed.isError, false, removed.text);
    assert.deepEqual(removed.data.team.members.map((m: { name: string; position: number }) => [m.name, m.position]), [["Editor", 0], ["Grader", 1], ["QC", 2]]);
    // A member id from another team isn't found.
    const other = (await call("create_team", { name: "O", members: [{ name: "Solo" }] })).data.team;
    const wrong = await call("update_team_member", { teamId: team.id, memberId: other.members[0].id, name: "x" });
    assert.equal(wrong.isError, true);
    assert.match(wrong.text, /no member with id/);
  });

  it("refuses to delete a team that unfinished tasks use, unless forced", async () => {
    const team = (await call("create_team", { name: "Busy", members: [{ name: "Solo" }] })).data.team;
    const task = await prisma.task.create({ data: { title: "Cut the vlog", description: "d", status: "pending", teamId: team.id } });
    await prisma.task.create({ data: { title: "Old", description: "d", status: "completed", teamId: team.id } });
    const refused = await call("delete_team", { id: team.id });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /used by 1 task.*Cut the vlog.*single agent.*force/);
    assert.equal(await prisma.team.count(), 1);
    const forced = await call("delete_team", { id: team.id, force: true });
    assert.equal(forced.isError, false, forced.text);
    assert.equal(forced.data.affectedTasks[0].id, task.id);
    assert.equal((await prisma.task.findUnique({ where: { id: task.id } })).teamId, null);
  });
});

describe("/api/v1/teams", () => {
  it("requires an API key on every route", async () => {
    const checks: [string, Promise<Response>][] = [
      ["GET list", v1Teams.GET(req("/api/v1/teams", "GET", undefined, null))],
      ["POST", v1Teams.POST(req("/api/v1/teams", "POST", { name: "x" }, null))],
      ["GET one", v1Team.GET(req("/api/v1/teams/a", "GET", undefined, null), params({ id: "a" }))],
      ["PATCH", v1Team.PATCH(req("/api/v1/teams/a", "PATCH", { name: "y" }, "tm_live_nope"), params({ id: "a" }))],
      ["DELETE", v1Team.DELETE(req("/api/v1/teams/a", "DELETE", undefined, null), params({ id: "a" }))],
      ["POST member", v1Members.POST(req("/api/v1/teams/a/members", "POST", { name: "m" }, null), params({ id: "a" }))],
      ["PATCH member", v1Member.PATCH(req("/api/v1/teams/a/members/b", "PATCH", { name: "m" }, null), params({ id: "a", memberId: "b" }))],
      ["DELETE member", v1Member.DELETE(req("/api/v1/teams/a/members/b", "DELETE", undefined, null), params({ id: "a", memberId: "b" }))],
      ["reorder", v1Reorder.POST(req("/api/v1/teams/a/members/reorder", "POST", { ids: [] }, null), params({ id: "a" }))],
    ];
    for (const [label, p] of checks) {
      const res = await p;
      assert.equal(res.status, 401, label);
      assert.ok(["missing_api_key", "invalid_api_key"].includes((await res.json()).error.code), label);
    }
    assert.equal(await prisma.team.count(), 0);
  });

  it("reads and writes a stage's effort and model tier", async () => {
    const created = await v1Teams.POST(req("/api/v1/teams", "POST", { name: "Vlog", members: [{ name: "Prep", effort: "low", modelTier: "fast" }, { name: "Edit" }] }));
    assert.equal(created.status, 201);
    const team = (await created.json()).data;
    assert.deepEqual([team.members[0].effort, team.members[0].modelTier, team.members[1].effort, team.members[1].modelTier], ["low", "fast", null, null]);
    const patched = await v1Member.PATCH(
      req(`/api/v1/teams/${team.id}/members/${team.members[1].id}`, "PATCH", { effort: "xhigh", modelTier: "strong" }),
      params({ id: team.id, memberId: team.members[1].id }),
    );
    assert.equal(patched.status, 200);
    const p = (await patched.json()).data;
    assert.deepEqual([p.member.effort, p.member.modelTier], ["xhigh", "strong"]);
    const bad = await v1Member.PATCH(
      req(`/api/v1/teams/${team.id}/members/${team.members[1].id}`, "PATCH", { modelTier: "gpt-5.6-luna" }),
      params({ id: team.id, memberId: team.members[1].id }),
    );
    assert.equal(bad.status, 400);
    const got = (await (await v1Team.GET(req(`/api/v1/teams/${team.id}`), params({ id: team.id }))).json()).data;
    assert.deepEqual([got.members[1].effort, got.members[1].modelTier], ["xhigh", "strong"]);
  });

  it("creates a video pipeline, edits a stage, reorders and deletes it", async () => {
    const created = await v1Teams.POST(req("/api/v1/teams", "POST", { name: "Video", workload: "video", members: PIPELINE }));
    assert.equal(created.status, 201);
    const team = (await created.json()).data;
    assert.deepEqual(team.members.map((m: { name: string }) => m.name), ["Selects", "Editor", "Grader"]);
    assert.equal(team.members[0].requiresApproval, true);
    const [selects, editor, grader] = team.members;

    const list = await (await v1Teams.GET(req("/api/v1/teams?workload=video"))).json();
    assert.equal(list.data.length, 1);
    assert.equal((await v1Teams.GET(req("/api/v1/teams?workload=cooking"))).status, 400);

    const patched = await v1Member.PATCH(
      req(`/api/v1/teams/${team.id}/members/${editor.id}`, "PATCH", { instructions: "Cut to 3 minutes.", requiresApproval: true }),
      params({ id: team.id, memberId: editor.id }),
    );
    assert.equal(patched.status, 200);
    const p = (await patched.json()).data;
    assert.deepEqual([p.member.instructions, p.member.requiresApproval], ["Cut to 3 minutes.", true]);

    const reordered = await v1Reorder.POST(
      req(`/api/v1/teams/${team.id}/members/reorder`, "POST", { ids: [editor.id, grader.id, selects.id] }),
      params({ id: team.id }),
    );
    assert.equal(reordered.status, 200);
    assert.deepEqual((await reordered.json()).data.members.map((m: { name: string }) => m.name), ["Editor", "Grader", "Selects"]);

    const renamed = await v1Team.PATCH(req(`/api/v1/teams/${team.id}`, "PATCH", { name: "Video v2", isDefault: true }), params({ id: team.id }));
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).data.isDefault, true);

    const got = await (await v1Team.GET(req(`/api/v1/teams/${team.id}`), params({ id: team.id }))).json();
    assert.equal(got.data.name, "Video v2");

    const del = await v1Team.DELETE(req(`/api/v1/teams/${team.id}`, "DELETE"), params({ id: team.id }));
    assert.equal(del.status, 200);
    assert.equal((await del.json()).data.team.id, team.id);
    const gone = await v1Team.GET(req(`/api/v1/teams/${team.id}`), params({ id: team.id }));
    assert.equal(gone.status, 404);
    assert.equal((await gone.json()).error.code, "team_not_found");
  });

  it("adds and removes members", async () => {
    const team = (await (await v1Teams.POST(req("/api/v1/teams", "POST", { name: "T" }))).json()).data;
    const added = await v1Members.POST(req(`/api/v1/teams/${team.id}/members`, "POST", { name: "Planner", instructions: "Plan." }), params({ id: team.id }));
    assert.equal(added.status, 201);
    const member = (await added.json()).data.member;
    assert.equal(member.position, 0);
    const del = await v1Member.DELETE(req(`/api/v1/teams/${team.id}/members/${member.id}`, "DELETE"), params({ id: team.id, memberId: member.id }));
    assert.equal(del.status, 200);
    assert.equal((await del.json()).data.team.members.length, 0);
    const again = await v1Member.DELETE(req(`/api/v1/teams/${team.id}/members/${member.id}`, "DELETE"), params({ id: team.id, memberId: member.id }));
    assert.equal(again.status, 404);
    assert.equal((await again.json()).error.code, "member_not_found");
  });

  it("uses the v1 error shape for validation and in-use failures", async () => {
    const bad = await v1Teams.POST(req("/api/v1/teams", "POST", { name: "x", workload: "cooking" }));
    assert.equal(bad.status, 400);
    const body = await bad.json();
    assert.equal(body.error.code, "invalid_request");
    assert.match(body.error.message, /Unknown workload/);
    const notObject = await v1Teams.POST(req("/api/v1/teams", "POST", ["x"]));
    assert.equal(notObject.status, 400);

    const team = (await (await v1Teams.POST(req("/api/v1/teams", "POST", { name: "Busy" }))).json()).data;
    await prisma.task.create({ data: { title: "Running one", description: "d", status: "running", teamId: team.id } });
    const refused = await v1Team.DELETE(req(`/api/v1/teams/${team.id}`, "DELETE"), params({ id: team.id }));
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error.code, "team_in_use");
    const forced = await v1Team.DELETE(req(`/api/v1/teams/${team.id}?force=true`, "DELETE"), params({ id: team.id }));
    assert.equal(forced.status, 200);
    assert.equal((await forced.json()).data.affectedTasks.count, 1);
  });
});
