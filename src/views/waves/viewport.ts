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

export interface LaneFit {
  k: number;
  lines: number;
  inline: boolean;
}

// Px ranges [k=0, k=1]: k=1 mirrors --fs-body and --fs-caption; k=0 stays legible (~10px).
const FIT = { title: [10, 14], meta: [10, 12], pad: [2, 8], gap: [1, 3], line: 1.25, maxLines: 4 } as const;
// Leaves a few px unused because 1.25 line boxes give fractional heights that browsers may round up per line, pushing meta past the lane bottom.
const SLACK = 3;
const mix = (r: readonly [number, number], k: number): number => r[0] + (r[1] - r[0]) * k;

function used(k: number, lines: number, inline: boolean): number {
  const t = mix(FIT.title, k) * FIT.line;
  const m = mix(FIT.meta, k) * FIT.line;
  const pad = 2 * mix(FIT.pad, k);
  return inline ? pad + t : pad + lines * t + mix(FIT.gap, k) + m;
}

// Fits a Waves row label into a lane height without ever dropping meta (#id and count).
export function fitLane(height: number): LaneFit {
  const room = height - 1 - SLACK; // Reserve 1px for the lane border.
  const lo = used(0, 2, false);
  const hi = used(1, 2, false);
  if (room >= lo) {
    // Solve k linearly while two title lines fit so text shrinks smoothly; expand up to maxLines at full size.
    const k = Math.min(1, (room - lo) / (hi - lo));
    const extra = k < 1 ? 0 : Math.floor((room - hi) / (mix(FIT.title, 1) * FIT.line));
    return { k, lines: Math.min(FIT.maxLines, 2 + extra), inline: false };
  }
  // Keep k at 0 once two lines no longer fit so text never grows as rows shrink; inline meta if one stacked line cannot fit.
  return { k: 0, lines: 1, inline: room < used(0, 1, false) };
}
