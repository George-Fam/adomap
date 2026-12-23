import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';

export type BurndownUnit = 'points' | 'count';

export function parseUnit(v: unknown): BurndownUnit | undefined {
  return v === 'points' || v === 'count' ? v : undefined;
}

// Return copies: snapshots are cached and shared with the other Pace charts.
export function inUnit(snaps: readonly HistorySnapshot[], unit: BurndownUnit): readonly HistorySnapshot[] {
  if (unit === 'points') return snaps;
  return snaps.map((s) => ({ ...s, items: s.items.map((it) => ({ ...it, points: 1 })) }));
}

export const NO_POINTS_HUB =
  'No items in this sprint have points. Choose Count to see the burndown by number of items.';
export const NO_POINTS_WIDGET =
  'No items in this sprint have points; use Count to see the burndown by number of items.';

export function noPoints(
  snaps: readonly HistorySnapshot[],
  counts: (it: HistorySnapshot['items'][number]) => boolean,
): boolean {
  let any = false;
  for (const s of snaps) {
    for (const it of s.items) {
      if (!counts(it)) continue;
      if (it.points) return false;
      any = true;
    }
  }
  return any;
}
