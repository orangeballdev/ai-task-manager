/** Where to put a box opened at `at` so all of it stays on screen, `margin` px from the edges.
 *  A box bigger than the screen starts at the top/left margin. */
export function clampToViewport(
  at: { x: number; y: number },
  box: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): { x: number; y: number } {
  const fit = (pos: number, size: number, room: number) => Math.max(margin, Math.min(pos, room - size - margin));
  return { x: fit(at.x, box.width, viewport.width), y: fit(at.y, box.height, viewport.height) };
}
