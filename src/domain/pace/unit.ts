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
