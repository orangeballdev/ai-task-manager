import { test } from "node:test";
import assert from "node:assert/strict";
import { chatTransferFiles, extractImageFiles, extractOtherFiles, extractTransferFiles, pastedImageName } from "../pasted-images";

const png = { name: "image.png", type: "image/png" };
const pdf = { name: "doc.pdf", type: "application/pdf" };

test("extractImageFiles returns images from files", () => {
  assert.deepEqual(extractImageFiles({ files: [png, pdf], getData: () => "" }), [png]);
});

test("extractImageFiles falls back to items", () => {
  const items = [
    { kind: "string", type: "text/html", getAsFile: () => null },
    { kind: "file", type: "image/png", getAsFile: () => png },
  ];
  assert.deepEqual(extractImageFiles({ files: [], items, getData: () => "" }), [png]);
});

test("extractImageFiles leaves text pastes alone", () => {
  assert.deepEqual(extractImageFiles({ files: [png], getData: () => "hello" }), []);
  assert.deepEqual(extractImageFiles({ files: [png], getData: () => "hello" }, { ignoreWhenText: false }), [png]);
});

test("extractImageFiles handles empty input", () => {
  assert.deepEqual(extractImageFiles(null), []);
  assert.deepEqual(extractImageFiles({ files: [pdf], getData: () => "" }), []);
});

test("pastedImageName renames generic clipboard names", () => {
  const now = new Date(2026, 9, 29, 9, 5, 7);
  assert.equal(pastedImageName(png, now), "screenshot-2026-10-29-090507.png");
  assert.equal(pastedImageName(png, now, 1), "screenshot-2026-10-29-090507-2.png");
  assert.equal(pastedImageName({ name: "", type: "image/jpeg" }, now), "screenshot-2026-10-29-090507.jpg");
  assert.equal(pastedImageName({ name: "mockup.png", type: "image/png" }, now), "mockup.png");
});

test("extractOtherFiles returns non-image files such as videos", () => {
  const mov = { name: "clip.MOV", type: "video/quicktime" };
  const png = { name: "a.png", type: "image/png" };
  assert.deepEqual(extractOtherFiles({ files: [mov, png] }), [mov]);
  assert.deepEqual(extractOtherFiles({ files: [png] }), []);
  assert.deepEqual(extractOtherFiles({ items: [{ kind: "file", type: "video/quicktime", getAsFile: () => mov }] }), [mov]);
  assert.deepEqual(extractOtherFiles(null), []);
});

test("extractTransferFiles keeps a text paste with a bundled image as text, but takes other files", () => {
  const mov = { name: "clip.mov", type: "video/quicktime" };
  const shot = { name: "image.png", type: "image/png" };
  const withText = (files: { name: string; type: string }[]) => ({ files, getData: () => "hello" });
  assert.deepEqual(extractTransferFiles(withText([shot])), []);
  assert.deepEqual(extractTransferFiles(withText([mov])), [mov]);
  assert.deepEqual(extractTransferFiles({ files: [shot, mov] }), [shot, mov]);
});

// The assistant chat composer's paste/drop (ChatComposer → composerFiles()).
const at = new Date(2026, 11, 21, 9, 5, 7);

test("chatTransferFiles picks up a screenshot exposed only through items (empty files)", () => {
  const shot = { name: "image.png", type: "image/png" };
  const items = [
    { kind: "string", type: "text/html", getAsFile: () => null },
    { kind: "file", type: "image/png", getAsFile: () => shot },
  ];
  const out = chatTransferFiles({ files: [], items, getData: () => "" }, { now: at });
  assert.equal(out.length, 1);
  assert.equal(out[0].file, shot);
  assert.equal(out[0].name, "screenshot-2026-12-21-090507.png");
});

test("chatTransferFiles names nameless or extension-less clipboard images by their type", () => {
  const nameless = { name: "", type: "image/png" };
  const macos = { name: "Pasted Graphic", type: "image/jpeg" };
  const out = chatTransferFiles({ files: [nameless, macos], getData: () => "" }, { now: at });
  assert.deepEqual(out.map((o) => o.name), ["screenshot-2026-12-21-090507.png", "Pasted Graphic.jpg"]);
});

test("chatTransferFiles numbers several pasted screenshots apart", () => {
  const a = { name: "image.png", type: "image/png" };
  const b = { name: "image.png", type: "image/png" };
  const out = chatTransferFiles({ files: [a, b], getData: () => "" }, { now: at });
  assert.deepEqual(out.map((o) => o.name), ["screenshot-2026-12-21-090507.png", "screenshot-2026-12-21-090507-2.png"]);
});

test("chatTransferFiles leaves a plain-text paste (and a text paste with a bundled image) to the browser", () => {
  assert.deepEqual(chatTransferFiles({ files: [], items: [{ kind: "string", type: "text/plain", getAsFile: () => null }], getData: () => "hello" }), []);
  assert.deepEqual(chatTransferFiles({ files: [{ name: "image.png", type: "image/png" }], getData: () => "copied cells" }), []);
  assert.deepEqual(chatTransferFiles(null), []);
});

test("chatTransferFiles on a drop keeps real names, takes other files, and ignores accompanying text", () => {
  const photo = { name: "photo.JPEG", type: "image/jpeg" };
  const notes = { name: "notes.md", type: "text/markdown" };
  const out = chatTransferFiles({ files: [photo, notes], getData: () => "file:///x" }, { ignoreWhenText: false, now: at });
  assert.deepEqual(out.map((o) => o.name), ["photo.JPEG", "notes.md"]);
});
