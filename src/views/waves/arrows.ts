import { arrowPath, type Box } from '../shared/helpers';

// The arrowhead keeps its size at every zoom (7 marker units times the highlighted stroke width of 2), so the board
// reserves this many real pixels past the last card, less the padding it already has there.
export const ARROW_HEAD_PX = 14;

const round = (n: number): number => Math.round(n * 10) / 10;

// Where two cards of one wave sit, in real pixels (already scaled): their sub-columns, the gap between
// sub-columns, the gap between rows, and the free width right of the source's sub-column.
export interface SameWave {
  fromSub: number;
  toSub: number;
  subGap: number;
  rowGap: number;
  rightRoom: number;
}

// Satisfied (dotted) links no longer push a card to a later wave, so linked cards can share a wave. The usual
// right-edge-to-left-edge curve would then run behind the cards and leave only fragments, so these arrows
// stay in the free strips between cards instead: the gutter beside a sub-column and the gap between rows.
// Lives here rather than in shared/helpers arrowPath so the Map keeps its look.
export function wavesArrowPath(from: Box, to: Box, same: SameWave | null): string {
  if (!same) return arrowPath(from, to);
  const y1 = from.top + from.height / 2;
  const y2 = to.top + to.height / 2;
  const step = same.toSub - same.fromSub;
  if (step === 0) {
    const x1 = from.left + from.width;
    // A cubic with both controls at x1 + d peaks at x1 + 0.75 d: aim the peak at the middle of the gutter.
    const d = (same.rightRoom / 2) * (4 / 3);
    return `M${round(x1)} ${round(y1)} C${round(x1 + d)} ${round(y1)} ${round(x1 + d)} ${round(y2)} ${round(x1)} ${round(y2)}`;
  }
  const dir = step > 0 ? 1 : -1;
  const sx = dir > 0 ? from.left + from.width : from.left;
  const ex = dir > 0 ? to.left : to.left + to.width;
  if (Math.abs(step) === 1) {
    const xm = (sx + ex) / 2;
    return `M${round(sx)} ${round(y1)} C${round(xm)} ${round(y1)} ${round(xm)} ${round(y2)} ${round(ex)} ${round(y2)}`;
  }
  // Two sub-columns apart: the middle one is in the way, so cross it along the gap between rows next to the source.
  const g1 = sx + (dir * same.subGap) / 2;
  const g2 = ex - (dir * same.subGap) / 2;
  const yGap = to.top > from.top ? from.top + from.height + same.rowGap / 2 : from.top - same.rowGap / 2;
  const pts = [
    [sx, y1],
    [g1, y1],
    [g1, yGap],
    [g2, yGap],
    [g2, y2],
    [ex, y2],
  ] as const;
  return pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${round(x)} ${round(y)}`).join(' ');
}
