import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { PaceInput } from './input';
import { formatNumber, plural, pointsAmount, pointsWord } from './stats';
import { unitOfTeam } from './teamUnit';

export type BurndownUnit = 'points' | 'count';

export function parseUnit(v: unknown): BurndownUnit | undefined {
  return v === 'points' || v === 'count' ? v : undefined;
}

export function unitOf(input: Pick<PaceInput, 'usePoints' | 'units' | 'team' | 'teams'>): BurndownUnit {
  const { units, usePoints, team, teams } = input;
  if (!units) return usePoints ? 'points' : 'count';
  return teams ? units.unit : unitOfTeam(units, team);
}

export interface UnitWords {
  short: 'pts' | 'items';
  long: 'points' | 'items';
  Long: 'Points' | 'Items';
  word: (n: number) => string;
  amount: (n: number) => string;
  spoken: (n: number) => string;
}

const itemWord = (n: number): string => (n === 1 ? 'item' : 'items');
const items = (n: number): string => `${formatNumber(n)} ${itemWord(n)}`;

const WORDS: Record<BurndownUnit, UnitWords> = {
  points: {
    short: 'pts',
    long: 'points',
    Long: 'Points',
    word: pointsWord,
    amount: pointsAmount,
    spoken: (n) => plural(n, 'point'),
  },
  count: { short: 'items', long: 'items', Long: 'Items', word: itemWord, amount: items, spoken: items },
};

export const unitWords = (unit: BurndownUnit): UnitWords => WORDS[unit];

// Return copies: snapshots are cached and shared with the other Pace charts.
export function inUnit(snaps: readonly HistorySnapshot[], unit: BurndownUnit): readonly HistorySnapshot[] {
  if (unit === 'points') return snaps;
  return snaps.map((s) => ({ ...s, items: s.items.map((it) => ({ ...it, points: 1 })) }));
}

export const NO_POINTS_HUB =
  'No items in this sprint have points. Choose Count to see the burndown by number of items.';
export const NO_POINTS_WIDGET =
  'No items in this sprint have points; use Count to see the burndown by number of items.';

export const NO_POINTS_FLOW = 'No items in this sprint have points, so there is nothing to show here.';
export const NO_POINTS_VELOCITY = 'No items in the sprints shown have points, so there is nothing to show here.';

export function noPoints(
  snaps: readonly HistorySnapshot[],
  counts: (it: HistorySnapshot['items'][number]) => boolean,
): boolean {
  let any = false;
  for (const s of snaps) {
    for (const it of s.items) {
      // Removed items are in no chart's totals, so their points cannot fill one.
      if (it.state_category === 'removed' || !counts(it)) continue;
      if (it.points) return false;
      any = true;
    }
  }
  return any;
}
