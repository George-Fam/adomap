export const MIN_SCALE = 0.3;
export const MAX_SCALE = 2.5;

export function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

export function fitScale(vw: number, vh: number, w: number, h: number): number {
  return clampScale(Math.min(vw / Math.max(w, 1), vh / Math.max(h, 1), 1));
}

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
