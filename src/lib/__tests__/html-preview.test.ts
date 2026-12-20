import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import fs from "fs";
import os from "os";
import path from "path";
import { HTML_PREVIEW_MAX_BYTES, documentSecurityHeaders, htmlPreviewMode, isHtmlFile } from "../html-preview";
import { contentTypeFor } from "../storage";
import { serveDiskFile, serveFileRow } from "../file-download";

describe("isHtmlFile", () => {
  it("matches .html/.htm/.xhtml whatever the case or the rest of the name", () => {
    assert.equal(isHtmlFile("Calgary-Rockies-Rental-Guide-Dec-2026.html"), true);
    assert.equal(isHtmlFile("index.HTM"), true);
    assert.equal(isHtmlFile("page.xhtml"), true);
    assert.equal(isHtmlFile("v1.2 report.final.html"), true);
  });

  it("falls back to the stored MIME type", () => {
    assert.equal(isHtmlFile("report", "text/html; charset=utf-8"), true);
    assert.equal(isHtmlFile("report", "application/octet-stream"), false);
  });

  it("rejects other files", () => {
    assert.equal(isHtmlFile("notes.md"), false);
    assert.equal(isHtmlFile("html"), false);
    assert.equal(isHtmlFile("clip.mp4", "video/mp4"), false);
  });
});

describe("htmlPreviewMode", () => {
  it("renders inline content directly", () => {
    assert.equal(htmlPreviewMode({ name: "a.html", content: "<p>hi</p>", size: 9 }), "inline");
  });

  it("fetches on-disk HTML, e.g. a 2.8 MB self-contained page over the inline-text limit", () => {
    assert.equal(htmlPreviewMode({ name: "guide.html", mimeType: "text/html", content: null, size: 2.8 * 1024 * 1024 }), "fetch");
    assert.equal(htmlPreviewMode({ name: "guide.html", mimeType: "application/octet-stream", content: null, size: 20 * 1024 * 1024 }), "fetch");
    assert.equal(htmlPreviewMode({ name: "guide.html", content: null, size: null }), "fetch");
  });

  it("allows at least 20 MB and stops above the limit", () => {
    assert.ok(HTML_PREVIEW_MAX_BYTES >= 20 * 1024 * 1024);
    assert.equal(htmlPreviewMode({ name: "huge.html", content: null, size: HTML_PREVIEW_MAX_BYTES + 1 }), "too-large");
    assert.equal(htmlPreviewMode({ name: "edge.html", content: null, size: HTML_PREVIEW_MAX_BYTES }), "fetch");
  });

  it("is null for non-HTML files", () => {
    assert.equal(htmlPreviewMode({ name: "clip.mp4", content: null, size: 10 }), null);
  });
});

describe("HTML content type and download headers", () => {
  it("maps HTML extensions to an HTML type", () => {
    assert.equal(contentTypeFor("a.html"), "text/html");
    assert.equal(contentTypeFor("a.HTM"), "text/html");
    assert.equal(contentTypeFor("a.xhtml"), "application/xhtml+xml");
  });

  it("sandboxes HTML and SVG documents but not other files", () => {
    assert.equal(documentSecurityHeaders("text/html")["Content-Security-Policy"], "sandbox allow-scripts");
    assert.equal(documentSecurityHeaders("text/html; charset=utf-8")["Content-Security-Policy"], "sandbox allow-scripts");
    assert.equal(documentSecurityHeaders("image/svg+xml")["Content-Security-Policy"], "sandbox allow-scripts");
    assert.deepEqual(documentSecurityHeaders("video/mp4"), {});
  });

  it("serves an on-disk HTML file inline as text/html with the sandbox CSP", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "html-preview-"));
    const abs = path.join(dir, "guide.html");
    fs.writeFileSync(abs, "<!doctype html><p>hi</p>");
    try {
      const res = await serveDiskFile(new NextRequest("http://localhost/x"), abs, { name: "guide.html", mimeType: contentTypeFor("guide.html"), inline: true });
      assert.equal(res.headers.get("content-type"), "text/html");
      assert.match(res.headers.get("content-disposition") ?? "", /^inline/);
      assert.equal(res.headers.get("content-security-policy"), "sandbox allow-scripts");
      assert.equal(await res.text(), "<!doctype html><p>hi</p>");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives inline HTML rows saved as octet-stream the right type", async () => {
    const res = await serveFileRow(new NextRequest("http://localhost/x"), {
      name: "page.htm", isFolder: false, content: null, blob: new TextEncoder().encode("<p>x</p>"), mimeType: "application/octet-stream", diskPath: null,
    }, { inline: true });
    assert.equal(res.headers.get("content-type"), "text/html");
    assert.equal(res.headers.get("content-security-policy"), "sandbox allow-scripts");
  });
});
