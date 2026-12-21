// Chat attachments — pure rules (src/lib/assistant-attachments.ts): what may be attached,
// the size limits, content sniffing, markers and their expansion for the model.
import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_TEXT_CHARS_IN_CONTEXT,
  attachmentIdsInHistory,
  attachmentMarker,
  checkAttachment,
  checkAttachmentBytes,
  unsupportedAttachmentsMessage,
  expandAttachments,
  formatBytes,
  parseAttachmentMarker,
  safeAttachmentName,
  sniffImageType,
  type LoadedAttachment,
} from "../assistant-attachments";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const PDF = new TextEncoder().encode("%PDF-1.7\n...");

test("checkAttachment accepts text, code, images and PDFs and maps their kind", () => {
  assert.deepEqual(checkAttachment("notes.md", "", 10), { ok: true, kind: "text", mimeType: "text/plain" });
  assert.deepEqual(checkAttachment("main.TS", "video/mp2t", 10), { ok: true, kind: "text", mimeType: "text/plain" });
  assert.deepEqual(checkAttachment("Dockerfile", "", 10), { ok: true, kind: "text", mimeType: "text/plain" });
  assert.deepEqual(checkAttachment("whatever.weird", "text/x-custom", 10), { ok: true, kind: "text", mimeType: "text/plain" });
  assert.deepEqual(checkAttachment("shot.JPG", "image/jpeg", 10), { ok: true, kind: "image", mimeType: "image/jpeg" });
  assert.deepEqual(checkAttachment("spec.pdf", "application/pdf", 10), { ok: true, kind: "pdf", mimeType: "application/pdf" });
});

test("checkAttachment refuses unsupported types, empty files and oversize files", () => {
  for (const name of ["app.exe", "archive.zip", "movie.mp4", "doc.docx", "noext"]) {
    const r = checkAttachment(name, "application/octet-stream", 10);
    assert.equal(r.ok, false, name);
    assert.match((r as { message: string }).message, /can't be attached/);
  }
  assert.equal(checkAttachment("a.txt", "text/plain", 0).ok, false);
  const big = checkAttachment("a.txt", "text/plain", MAX_ATTACHMENT_BYTES.text + 1);
  assert.equal(big.ok, false);
  assert.match((big as { message: string }).message, /at most 1\.0 MB/);
  assert.equal(checkAttachment("a.png", "image/png", MAX_ATTACHMENT_BYTES.image).ok, true);
  assert.equal(checkAttachment("a.png", "image/png", MAX_ATTACHMENT_BYTES.image + 1).ok, false);
  assert.equal(checkAttachment("a.pdf", "application/pdf", MAX_ATTACHMENT_BYTES.pdf + 1).ok, false);
});

test("checkAttachmentBytes checks the content matches the kind", () => {
  assert.deepEqual(checkAttachmentBytes("a.png", "image", "image/png", PNG), { ok: true, kind: "image", mimeType: "image/png" });
  // The stored type follows the bytes, not the extension.
  assert.deepEqual(checkAttachmentBytes("a.jpg", "image", "image/jpeg", PNG), { ok: true, kind: "image", mimeType: "image/png" });
  assert.equal(checkAttachmentBytes("a.png", "image", "image/png", new TextEncoder().encode("<svg/>")).ok, false);
  assert.equal(checkAttachmentBytes("a.pdf", "pdf", "application/pdf", PDF).ok, true);
  assert.equal(checkAttachmentBytes("a.pdf", "pdf", "application/pdf", PNG).ok, false);
  assert.equal(checkAttachmentBytes("a.txt", "text", "text/plain", new TextEncoder().encode("héllo")).ok, true);
  assert.equal(checkAttachmentBytes("a.txt", "text", "text/plain", Uint8Array.from([0x68, 0x00, 0x69])).ok, false);
  assert.equal(checkAttachmentBytes("a.txt", "text", "text/plain", Uint8Array.from([0xff, 0xfe, 0x41])).ok, false);
});

test("sniffImageType recognises PNG, JPEG, GIF and WebP", () => {
  assert.equal(sniffImageType(PNG), "image/png");
  assert.equal(sniffImageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImageType(new TextEncoder().encode("GIF89a")), "image/gif");
  assert.equal(sniffImageType(new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ")), "image/webp");
  assert.equal(sniffImageType(new TextEncoder().encode("hello")), null);
});

test("safeAttachmentName strips paths and control characters, keeps the extension when shortening", () => {
  assert.equal(safeAttachmentName("../../etc/passwd"), "passwd");
  assert.equal(safeAttachmentName("C:\\Users\\me\\report.pdf"), "report.pdf");
  assert.equal(safeAttachmentName('a"b<c>\u0007.txt'), "abc.txt");
  assert.equal(safeAttachmentName(".."), "file");
  const long = safeAttachmentName(`${"x".repeat(300)}.md`);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith(".md"));
});

test("formatBytes", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
});

test("markers round-trip and are found in the history's user messages only", () => {
  const marker = attachmentMarker({ id: "cabc123", name: "my (draft) notes].md", mimeType: "text/plain", size: 2048 });
  assert.equal(marker, "[Attached file: my draft notes.md (text/plain, 2.0 KB) #att:cabc123]");
  assert.deepEqual(parseAttachmentMarker(marker), { id: "cabc123", name: "my draft notes.md", mimeType: "text/plain" });
  assert.equal(parseAttachmentMarker(`please read ${marker}`), null);
  assert.equal(parseAttachmentMarker("[Attached file: x]"), null);

  const history: Anthropic.MessageParam[] = [
    { role: "user", content: [{ type: "text", text: marker }, { type: "text", text: "summarize" }] },
    { role: "assistant", content: [{ type: "text", text: attachmentMarker({ id: "zzz", name: "a.txt", mimeType: "text/plain", size: 1 }) }] },
    { role: "user", content: [{ type: "text", text: marker }] },
  ];
  assert.deepEqual(attachmentIdsInHistory(history), ["cabc123"]);
});

test("expandAttachments replaces markers with text, image and document blocks", () => {
  const text = { id: "t1", name: "notes.md", mimeType: "text/plain", size: 5 };
  const img = { id: "i1", name: "shot.png", mimeType: "image/png", size: PNG.length };
  const pdf = { id: "p1", name: "spec.pdf", mimeType: "application/pdf", size: PDF.length };
  const gone = { id: "g1", name: "old.txt", mimeType: "text/plain", size: 3 };
  const assistantTurn: Anthropic.MessageParam = { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "ok" }] };
  const history: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: [text, img, pdf, gone].map((a) => ({ type: "text" as const, text: attachmentMarker(a) })).concat([{ type: "text", text: "What's in these?" }]),
    },
    assistantTurn,
    { role: "user", content: "plain string message" },
  ];
  const loaded = new Map<string, LoadedAttachment>([
    ["t1", { id: "t1", name: "notes.md", mimeType: "text/plain", kind: "text", data: Buffer.from("hello <world>") }],
    ["i1", { id: "i1", name: "shot.png", mimeType: "image/png", kind: "image", data: Buffer.from(PNG) }],
    ["p1", { id: "p1", name: "spec.pdf", mimeType: "application/pdf", kind: "pdf", data: Buffer.from(PDF) }],
    ["g1", { id: "g1", name: "old.txt", mimeType: "text/plain", kind: "text", data: null }],
  ]);
  const out = expandAttachments(history, loaded);
  const blocks = out[0].content as Anthropic.ContentBlockParam[];
  assert.deepEqual(blocks.map((b) => b.type), ["text", "text", "image", "document", "text", "text"]);
  assert.equal((blocks[0] as Anthropic.TextBlockParam).text, '<attached_file name="notes.md">\nhello <world>\n</attached_file>');
  assert.equal((blocks[1] as Anthropic.TextBlockParam).text, "Attached image: shot.png");
  assert.deepEqual((blocks[2] as Anthropic.ImageBlockParam).source, { type: "base64", media_type: "image/png", data: Buffer.from(PNG).toString("base64") });
  assert.equal((blocks[3] as Anthropic.DocumentBlockParam).title, "spec.pdf");
  assert.match((blocks[4] as Anthropic.TextBlockParam).text, /"old\.txt" is no longer available/);
  assert.equal((blocks[5] as Anthropic.TextBlockParam).text, "What's in these?");
  // Assistant turns (thinking included) and messages without markers are passed through as-is.
  assert.equal(out[1], assistantTurn);
  assert.equal(out[2], history[2]);
  // The stored history isn't modified.
  assert.equal((history[0].content as Anthropic.TextBlockParam[])[0].text, attachmentMarker(text));
});

test("expandAttachments truncates very long text files", () => {
  const a = { id: "t1", name: "big.log", mimeType: "text/plain", size: 1 };
  const history: Anthropic.MessageParam[] = [{ role: "user", content: [{ type: "text", text: attachmentMarker(a) }] }];
  const data = Buffer.from("x".repeat(MAX_TEXT_CHARS_IN_CONTEXT + 10));
  const out = expandAttachments(history, new Map([["t1", { ...a, kind: "text" as const, data }]]));
  const text = ((out[0].content as Anthropic.TextBlockParam[])[0]).text;
  assert.match(text, /truncated: showing the first 150000 of 150010 characters/);
});

test("a clipboard image without a usable extension is accepted by its declared type", () => {
  assert.deepEqual(checkAttachment("Pasted Graphic", "image/png", 2048), { ok: true, kind: "image", mimeType: "image/png" });
  assert.deepEqual(checkAttachment("image", "image/webp", 2048), { ok: true, kind: "image", mimeType: "image/webp" });
  // Image formats the model can't read get a message that says which ones it can.
  const tiff = checkAttachment("scan.tiff", "image/tiff", 2048);
  assert.equal(tiff.ok, false);
  assert.match(!tiff.ok ? tiff.message : "", /TIFF images can't be attached\. Use a PNG, JPEG, GIF or WebP image/);
});

test("an oversized pasted screenshot is refused with the size and the limit", () => {
  const r = checkAttachment("screenshot-2026-12-21-090507.png", "image/png", MAX_ATTACHMENT_BYTES.image + 1);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.message : "", /is 5\.0 MB; Images can be at most 5\.0 MB/);
});

test("unsupportedAttachmentsMessage: only a text-only (Codex) connection refuses images and PDFs", () => {
  for (const type of ["api", "cli", "openai", "claude-pki", null, undefined]) {
    assert.equal(unsupportedAttachmentsMessage(type, ["image", "pdf"]), null, String(type));
  }
  assert.equal(unsupportedAttachmentsMessage("codex-cli", ["text"]), null);
  assert.equal(unsupportedAttachmentsMessage("codex-cli", []), null);
  assert.match(unsupportedAttachmentsMessage("codex-cli", ["image"]) ?? "", /^Images can't be sent to a Codex connection/);
  assert.match(unsupportedAttachmentsMessage("codex-cli", ["text", "pdf"]) ?? "", /^PDFs can't/);
  assert.match(unsupportedAttachmentsMessage("codex-cli", ["image", "pdf"]) ?? "", /^Images and PDFs can't/);
});
