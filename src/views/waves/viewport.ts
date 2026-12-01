/**
 * Zoom of the board. The board is laid out again at each scale (no bitmap scaling) and panned
 * by native scrolling; these helpers keep the arithmetic out of the DOM code.
 */
export const MIN_SCALE = 0.3;
export const MAX_SCALE = 2.5;

export function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

/** Scale that shows the whole board (`w` x `h` at scale 1) in an area of `vw` x `vh`, at most 1. */
export function fitScale(vw: number, vh: number, w: number, h: number): number {
  return clampScale(Math.min(vw / Math.max(w, 1), vh / Math.max(h, 1), 1));
}

/**
 * Scroll position after zooming from `from` to `to`, so the board point under the anchor
 * (`ax`, `ay`, relative to the visible area) stays under it.
 */
export function scrollAfterZoom(
  scroll: { left: number; top: number },
  from: number,
  to: number,
  ax: number,
  ay: number,
): { left: number; top: number } {
  const k = to / from;
  return { left: Math.max(0, (scroll.left + ax) * k - ax), top: Math.max(0, (scroll.top + ay) * k - ay) };
}
