// Small-screen behaviour of the shared layout pieces: where a sub menu opens, keeping
// a right-click or "⋯" menu on screen, and scrolling a tab strip to its active tab.
import { test } from "node:test";
import assert from "node:assert/strict";
import { subMenuPosition } from "@/components/ui/dropdown-menu";
import { tabScrollDelta } from "@/hooks/useActiveTabInView";
import { clampToViewport } from "@/lib/clamp-to-viewport";

const phone = { width: 360, height: 640 };
const menu = { width: 180, height: 220 };

test("a sub menu opens below its trigger on a phone and beside it on a wider screen", () => {
  assert.equal(subMenuPosition(true).side, "bottom");
  assert.equal(subMenuPosition(false).side, "right");
});

test("a menu opened near an edge is moved back inside the viewport", () => {
  assert.deepEqual(clampToViewport({ x: 40, y: 60 }, menu, phone), { x: 40, y: 60 });
  assert.deepEqual(clampToViewport({ x: 350, y: 630 }, menu, phone), { x: 172, y: 412 });
  assert.deepEqual(clampToViewport({ x: 0, y: 0 }, menu, phone), { x: 8, y: 8 });
});

test("a menu bigger than the viewport starts at the top left margin", () => {
  assert.deepEqual(clampToViewport({ x: 200, y: 300 }, { width: 400, height: 900 }, phone), { x: 8, y: 8 });
});

test("a tab strip only scrolls when the active tab is cut off, and shows a bit of the next one", () => {
  const strip = { left: 16, right: 376 };
  assert.equal(tabScrollDelta(strip, { left: 100, right: 180 }), 0);
  assert.equal(tabScrollDelta(strip, { left: 340, right: 440 }), 96);
  assert.equal(tabScrollDelta(strip, { left: -60, right: 20 }), -108);
});
