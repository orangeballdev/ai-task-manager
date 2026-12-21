// The Voice skill's DB half against a real throwaway database: the built-in row, versions and
// rollback, onboarding drafts, learned rules through the Inbox, and the per-task decision.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTempDatabase } from "./helpers/temp-db";

const tmp = createTempDatabase("ctm-voice-");

type Store = typeof import("../voice-store");
type Inbox = typeof import("../inbox-store");
type Skills = typeof import("../skills-store");
let store: Store;
let inbox: Inbox;
let skills: Skills;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prisma: any;

before(async () => {
  store = await import("../voice-store");
  inbox = await import("../inbox-store");
  skills = await import("../skills-store");
  prisma = (await import("../db")).prisma;
});

after(async () => {
  await prisma?.$disconnect?.();
  tmp.cleanup();
});

describe("Voice skill", () => {
  it("is created once, built in, and can't be deleted", async () => {
    const a = await store.ensureVoiceSkill();
    const b = await store.ensureVoiceSkill();
    assert.equal(a.id, b.id);
    assert.equal(a.builtIn, "voice");
    const del = await skills.deleteSkill("voice");
    assert.equal(del.ok, false);
    if (!del.ok) assert.equal(del.status, 403);
  });

  it("versions every change and rolls back", async () => {
    const v1 = await store.saveVoice({ content: "Warm and direct.", source: "onboarding", note: "Onboarding" });
    assert.ok(v1.ok);
    const v2 = await store.saveVoice({ content: "Warm and direct.\n\n## Avoid\n- delve", note: "No delve" });
    assert.ok(v2.ok && v2.value.version === 2);
    if (!v2.ok) return;
    assert.deepEqual(v2.value.versions.map((v) => [v.version, v.source, v.note]), [[2, "edit", "No delve"], [1, "onboarding", "Onboarding"]]);
    assert.equal(v2.value.versions[0].current, true);
    const back = await store.rollbackVoice(1);
    assert.ok(back.ok);
    if (!back.ok) return;
    assert.equal(back.value.skill.content, "Warm and direct.");
    assert.equal(back.value.version, 3);
    assert.equal(back.value.versions[0].note, "Rolled back to v1");
    const same = await store.rollbackVoice(3);
    assert.equal(same.ok, false);
    assert.equal((await store.rollbackVoice(99)).ok, false);
  });

  it("drafts from onboarding without a model and saves on request", async () => {
    const r = await store.draftVoice({ answers: { tone: "dry, brief", signoff: "Cheers, Joe" }, samples: ["It's done. Cheers, Joe"], save: true }, null);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.value.saved, true);
    assert.equal(r.value.model, null);
    assert.match(r.value.content, /Cheers, Joe/);
    assert.ok(r.value.warnings.length > 0);
    const v = await store.getVoice();
    assert.equal(v.versions[0].source, "onboarding");
    assert.deepEqual(v.onboarding?.samples, ["It's done. Cheers, Joe"]);
  });

  it("proposes a learned rule into the Inbox and merges it on approval", async () => {
    const model: import("../voice-store").VoiceModel = async () => ({ text: '{"rule": "Never open with \\"I hope this finds you well\\"", "reason": "You deleted it."}', model: "test" });
    const r = await store.proposeVoiceRule({ before: "I hope this finds you well. Here it is.", after: "Here it is." }, model);
    assert.ok(r.ok && r.value.proposed);
    if (!r.ok || !r.value.proposed) return;
    const listing = await inbox.listInbox({ type: "approval" });
    assert.ok(listing.ok);
    const item = listing.ok && listing.value.items.find((i) => i.kind === "voice_rule");
    assert.ok(item);
    const decided = await inbox.decideInboxItem({ id: `voice_rule:${r.value.suggestion.id}`, decision: "approve", feedback: "Never open with pleasantries" });
    assert.ok(decided.ok);
    const v = await store.getVoice();
    assert.match(v.skill.content, /## Learned from edits\n- Never open with pleasantries/);
    assert.equal(v.versions[0].source, "learned");
    assert.equal(v.pendingSuggestions, 0);
    // Already in the guide → nothing proposed.
    const again = await store.proposeVoiceRule({ feedback: "same again" }, async () => ({ text: '{"rule": "Never open with pleasantries"}', model: "test" }));
    assert.ok(again.ok && !again.value.proposed);
  });

  it("dismisses a rule; a model saying 'nothing to learn' proposes nothing", async () => {
    const none = await store.proposeVoiceRule({ feedback: "wrong date" }, async () => ({ text: '{"rule": null, "reason": "A factual fix."}', model: "test" }));
    assert.ok(none.ok && !none.value.proposed);
    const r = await store.proposeVoiceRule({ before: "Just wanted to say hello. It's live.", after: "It's live." }, null);
    assert.ok(r.ok && r.value.proposed);
    if (!r.ok || !r.value.proposed) return;
    const d = await inbox.decideInboxItem({ id: `voice_rule:${r.value.suggestion.id}`, decision: "reject" });
    assert.ok(d.ok);
    assert.equal((await store.dismissVoiceSuggestion(r.value.suggestion.id)).ok, false);
  });

  it("decides per task and labels detected tasks", async () => {
    const task = await prisma.task.create({ data: { title: "Write a newsletter about the launch", description: "For customers." , workload: "general", outputType: "result" } });
    const v = await store.resolveVoiceForTask(task);
    assert.equal(v.decision.include, true);
    assert.match(v.promptSection, /^## Writing voice/);
    const after = await prisma.task.findUnique({ where: { id: task.id } });
    assert.deepEqual(JSON.parse(after.labels), ["external-comms"]);
    const optedOut = await store.resolveVoiceForTask({ ...task, labels: JSON.stringify(["no-voice"]) });
    assert.equal(optedOut.promptSection, "");
    await store.setAutoInclude(false);
    const off = await store.resolveVoiceForTask({ ...task, id: task.id, labels: null });
    assert.equal(off.decision.reason, "auto_off");
  });
});
