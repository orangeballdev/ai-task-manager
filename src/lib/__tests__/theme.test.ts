// Theming: the new pages (the chat) follow the selected
// theme. Checked on what decides it: the ThemeProvider in the root layout (puts .dark on
// <html>), a dark value for every Calm Duet token in globals.css, AA contrast for text on the
// page and sidebar backgrounds in both palettes, the light-only contrast fixes being scoped to
// light, and no hard-coded colours left in the new pages' components.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const css = read("src/app/globals.css");

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, selector);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("\n}", start));
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  return vars;
}

function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const light = block(":root");
const dark = block(".dark");

test("the root layout applies the theme: ThemeProvider (class on <html>), no light-only color scheme", () => {
  const layout = read("src/app/layout.tsx");
  assert.match(layout, /import \{ ThemeProvider \} from "@\/components\/ThemeProvider"/);
  // Both the signed-in shell and the signed-out pages are inside it.
  assert.equal(layout.split("<ThemeProvider>").length - 1, 2);
  assert.match(layout, /colorScheme: "light dark"/);
  const provider = read("src/components/ThemeProvider.tsx");
  assert.match(provider, /attribute="class"/);
  assert.match(provider, /defaultTheme="dark"/);
  assert.match(provider, /enableSystem/);
});

test("every Calm Duet colour token has a dark value", () => {
  const colourTokens = Object.keys(light).filter((k) => k.startsWith("--duet-") && light[k].startsWith("#"));
  assert.ok(colourTokens.length > 30);
  const missing = colourTokens.filter((k) => !(k in dark));
  assert.deepEqual(missing, []);
  assert.equal(dark["--primary-foreground"], "var(--duet-main)");
  assert.match(css, /\.dark \{\s*color-scheme: dark;/);
});

test("text passes AA (4.5:1) on the page and sidebar backgrounds in light and dark", () => {
  for (const [name, p] of [["light", light], ["dark", dark]] as const) {
    for (const bg of ["--duet-main", "--duet-side", "--duet-hero"]) {
      // The hero only carries the heading and its subtitle (text, text2); hints sit on the composer.
      const fgs = bg === "--duet-hero" ? ["--duet-text", "--duet-text2"] : ["--duet-text", "--duet-text2", "--duet-muted", "--duet-faint"];
      for (const fg of fgs) {
        const ratio = contrast(p[fg], p[bg]);
        assert.ok(ratio >= 4.5, `${name}: ${fg} on ${bg} is ${ratio.toFixed(2)}:1`);
      }
    }
    // Status words and the brand on the page background.
    for (const fg of ["--duet-ok", "--duet-bad", "--duet-review", "--duet-unread", "--duet-brand"]) {
      const ratio = contrast(p[fg], p["--duet-main"]);
      assert.ok(ratio >= 3, `${name}: ${fg} on --duet-main is ${ratio.toFixed(2)}:1`);
    }
  }
});

test("the light-theme contrast fixes don't apply in dark mode", () => {
  const fixes = css.slice(css.indexOf("*/", css.indexOf("Light-theme contrast fixes")) + 2);
  const rules = fixes.match(/^[^\s/*][^\n{]*/gm) ?? [];
  assert.ok(rules.length > 50);
  for (const r of rules) assert.match(r, /^html:not\(\.dark\) /, r);
});

test("the chat's brand buttons are readable in both themes", () => {
  // The send button and the New chat badge: text-primary-foreground on bg-brand.
  assert.ok(contrast(light["--primary-foreground"], light["--duet-brand"]) >= 4.5);
  assert.equal(dark["--primary-foreground"], "var(--duet-main)");
  assert.ok(contrast(dark["--duet-main"], dark["--duet-brand"]) >= 4.5);
});

test("the chat uses theme tokens, not hard-coded colours", () => {
  // Allowed: overlays drawn on top of media (a play button on a video frame, the HTML preview's
  // own white page) and the decorative video card in the hero illustration.
  const allowed = [/bg-white\/90 text-\[#222\]/, /overflow-hidden bg-white">/, /#8fd0e6|#3d8fb3|#1d5f80/, /text-white \[text-shadow/];
  for (const file of ["src/components/chat/ChatApp.tsx", "src/components/chat/ChatComposer.tsx", "src/components/chat/ChatSidebar.tsx", "src/components/chat/ChatMessages.tsx", "src/components/chat/AssistantMark.tsx"]) {
    for (const line of read(file).split("\n")) {
      if (!/bg-white|(?:text|bg|border)-\[#|bg-black\/\[/.test(line)) continue;
      assert.ok(allowed.some((a) => a.test(line)), `${file}: ${line.trim().slice(0, 120)}`);
    }
  }
});
