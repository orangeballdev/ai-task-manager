import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EXTERNAL_COMMS_LABEL,
  LEARNED_HEADING,
  NO_VOICE_LABEL,
  VOICE_QUESTIONS,
  VOICE_SOFT_LIMIT_CHARS,
  buildDraftInput,
  buildLearnInput,
  buildVoicePromptSection,
  changeStats,
  detectExternalComms,
  fallbackVoiceDraft,
  formatDiff,
  guideHasRule,
  heuristicRule,
  lineDiff,
  mergeVoiceRule,
  normalizeDraft,
  normalizeRule,
  parseLabels,
  parseLearnInput,
  parseLearnReply,
  parseOnboardingInput,
  taskUsesVoice,
  voiceDecision,
  voiceSize,
} from "../voice";

describe("voiceSize", () => {
  it("warns past the ~1 page limit", () => {
    assert.equal(voiceSize("short").warning, null);
    const big = voiceSize("x".repeat(VOICE_SOFT_LIMIT_CHARS + 1));
    assert.equal(big.over, true);
    assert.match(big.warning ?? "", /over the ~1 page limit/);
    assert.equal(voiceSize("").words, 0);
  });
});

describe("detectExternalComms / voiceDecision", () => {
  const base = { labels: null, autoInclude: true, voiceContent: "Be brief." };
  it("detects comms tasks", () => {
    assert.equal(detectExternalComms({ title: "Write a blog post about the launch" }), "blog post");
    assert.equal(detectExternalComms({ title: "Draft a reply to Sam's email", workload: "general" }), "reply");
    assert.equal(detectExternalComms({ title: "Instagram captions for the reel" }), "captions");
    assert.equal(detectExternalComms({ title: "Summarise the quarterly numbers" }), null);
    // A weak noun needs a writing verb.
    assert.equal(detectExternalComms({ title: "Email stats for Q3" }), null);
  });
  it("only looks at the title of coding tasks", () => {
    assert.equal(detectExternalComms({ title: "Fix email validation", description: "Write a reply to the user", workload: "coding" }), null);
    assert.equal(detectExternalComms({ title: "Fix login", description: "and draft a newsletter", workload: "coding" }), null);
    assert.equal(detectExternalComms({ title: "Write release newsletter", workload: "coding" }), "newsletter");
  });
  it("labels opt in and out", () => {
    assert.deepEqual(voiceDecision({ ...base, labels: JSON.stringify([EXTERNAL_COMMS_LABEL]), title: "Anything" }), { include: true, reason: "label", matched: null, addLabel: false });
    const out = voiceDecision({ ...base, labels: [EXTERNAL_COMMS_LABEL, NO_VOICE_LABEL], title: "Write a blog post" });
    assert.equal(out.include, false);
    assert.equal(out.reason, "opted_out");
  });
  it("detected tasks are included and labelled unless auto is off", () => {
    const d = voiceDecision({ ...base, title: "Write a newsletter" });
    assert.equal(d.include, true);
    assert.equal(d.reason, "detected");
    assert.equal(d.addLabel, true);
    const off = voiceDecision({ ...base, autoInclude: false, title: "Write a newsletter" });
    assert.equal(off.include, false);
    assert.equal(off.reason, "auto_off");
    assert.equal(voiceDecision({ ...base, title: "Refactor the parser" }).reason, "not_comms");
  });
  it("an empty voice isn't included", () => {
    const d = voiceDecision({ ...base, voiceContent: " ", labels: [EXTERNAL_COMMS_LABEL] });
    assert.equal(d.include, false);
    assert.equal(d.reason, "empty");
  });
  it("taskUsesVoice / parseLabels", () => {
    assert.deepEqual(parseLabels("not json"), []);
    assert.equal(taskUsesVoice(JSON.stringify(["External-Comms"])), true);
    assert.equal(taskUsesVoice(JSON.stringify([EXTERNAL_COMMS_LABEL, NO_VOICE_LABEL])), false);
    assert.equal(taskUsesVoice(null), false);
  });
  it("prompt section pastes the guide", () => {
    const p = buildVoicePromptSection("  - Short sentences.\n");
    assert.match(p, /^## Writing voice/);
    assert.ok(p.endsWith("- Short sentences."));
  });
});

describe("onboarding", () => {
  it("has about ten questions with unique ids", () => {
    assert.equal(VOICE_QUESTIONS.length, 10);
    assert.equal(new Set(VOICE_QUESTIONS.map((q) => q.id)).size, 10);
  });
  it("validates answers and samples", () => {
    assert.equal(parseOnboardingInput({}).ok, false);
    assert.equal(parseOnboardingInput({ answers: { nope: "x" } }).ok, false);
    assert.equal(parseOnboardingInput({ samples: ["a", "b", "c", "d", "e", "f"] }).ok, false);
    const r = parseOnboardingInput({ answers: { tone: " warm, direct ", avoid: "" }, samples: ["Hi Sam,", "  "] });
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.deepEqual(r.value.answers, { tone: "warm, direct" });
    assert.deepEqual(r.value.samples, ["Hi Sam,"]);
    assert.ok(r.value.warnings.some((w) => /writing sample/.test(w)));
  });
  it("builds the draft prompt and a no-model draft", () => {
    const input = { answers: { tone: "warm, direct", avoid: "I hope this finds you well; delve", signoff: "Cheers, Joe" }, samples: ["Hi Sam. Quick one. It's done. Cheers, Joe"] };
    const prompt = buildDraftInput(input);
    assert.match(prompt, /<sample 1>/);
    assert.match(prompt, /How would you describe your tone/);
    const draft = fallbackVoiceDraft(input);
    assert.match(draft, /## Avoid\n- I hope this finds you well\n- delve/);
    assert.match(draft, /## Openers & sign-offs\n- Cheers, Joe/);
    assert.match(draft, /contractions/);
  });
  it("normalizes a fenced draft", () => {
    assert.equal(normalizeDraft("```markdown\n# Voice\n- a\n```"), "# Voice\n- a");
    assert.equal(normalizeDraft("Here is the guide:\n- a"), "- a");
  });
});

describe("learning from edits", () => {
  it("validates input", () => {
    assert.equal(parseLearnInput({}).ok, false);
    assert.equal(parseLearnInput({ before: "a", after: "a" }).ok, false);
    assert.ok(parseLearnInput({ feedback: "too formal" }).ok);
    assert.ok(parseLearnInput({ before: "a", after: "b", taskId: "t1" }).ok);
  });
  it("diffs lines", () => {
    const d = lineDiff("a\nb\nc", "a\nx\nc");
    assert.deepEqual(d.map((l) => l.type), ["same", "del", "add", "same"]);
    assert.equal(formatDiff(d), "- b\n+ x");
    assert.deepEqual(changeStats("a\nb", "a\nb\nc"), { added: 1, removed: 0 });
  });
  it("heuristic rule: dropped pleasantry and shorter sentences", () => {
    const before = "I hope this finds you well. I wanted to let you know that we have now completed the migration of all of your projects to the new platform as discussed. Please let me know if there is anything else at all that we can help you with going forward.";
    const after = "The migration is done. All your projects are on the new platform. Shout if anything looks off.";
    const r = heuristicRule(before, after);
    assert.ok(r);
    assert.match(r!.rule, /^Never open with "I hope this finds you well"; keep sentences short/);
  });
  it("heuristic rule: nothing clear → null", () => {
    assert.equal(heuristicRule("The build passed.", "The build has passed."), null);
  });
  it("parses the model's reply", () => {
    assert.deepEqual(parseLearnReply('{"rule": "Shorter sentences", "reason": "cut words"}'), { rule: "Shorter sentences", reason: "cut words" });
    assert.deepEqual(parseLearnReply('Sure: {"rule": null, "reason": "factual fix"}'), { rule: null, reason: "factual fix" });
    assert.equal(parseLearnReply("no json"), undefined);
    assert.equal(normalizeRule("- " + "a".repeat(300)).length, 240);
  });
  it("learn prompt includes the guide, diff and feedback", () => {
    const p = buildLearnInput({ before: "Hello there. Kindly review.", after: "Hi. Please review.", feedback: "less stiff" }, "- Be brief.");
    assert.match(p, /Current voice guide\n\n- Be brief\./);
    assert.match(p, /- Kindly review\./);
    assert.match(p, /User's feedback\n\nless stiff/);
  });
  it("merges a rule under the learned heading once", () => {
    const one = mergeVoiceRule("Warm and direct.\n\n## Avoid\n- delve", "Shorter sentences");
    assert.equal(one, `Warm and direct.\n\n## Avoid\n- delve\n\n${LEARNED_HEADING}\n- Shorter sentences`);
    const two = mergeVoiceRule(`${one}\n\n## Examples\n- x`, "No emoji");
    assert.match(two, new RegExp(`${LEARNED_HEADING}\\n- Shorter sentences\\n- No emoji\\n\\n## Examples`));
    assert.equal(mergeVoiceRule(one, "shorter sentences."), one, "duplicate ignored");
    assert.equal(guideHasRule(one, "Shorter Sentences!"), true);
    assert.equal(mergeVoiceRule("", "Be brief"), `${LEARNED_HEADING}\n- Be brief`);
  });
});
