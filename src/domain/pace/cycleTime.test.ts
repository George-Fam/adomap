import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import type { MapColumn, MapModel } from '../mapModel';
import {
  headlineParts,
  outliersOf,
  timeToFinish,
  timeToFinishSentence,
  trendOf,
  trendText,
  type FinishedItem,
} from './cycleTime';
import type { PaceInput } from './input';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const DAY = 86_400_000;
const T0 = Date.parse('2026-01-05T00:00:00Z');
const iso = (ms: number): string => new Date(ms).toISOString();

/** Sprints 1 to `n`, two weeks each from T0, all finished by `asOf` but the last. */
const columns = (n: number): MapColumn[] =>
  Array.from({ length: n }, (_, k) => ({
    path: `P\\S${k + 1}`,
    name: `S${k + 1}`,
    start: iso(T0 + k * 14 * DAY),
    finish: iso(T0 + k * 14 * DAY + 13 * DAY),
  }));

/** A finished item in sprint `k` (0-based) that took `days` calendar days. */
const done = (id: number, k: number, days: number): WorkItem =>
  workItem(id, {
    state: 'Closed',
    state_category: 'completed',
    activated: iso(T0 + k * 14 * DAY + DAY),
    closed: iso(T0 + k * 14 * DAY + DAY + days * DAY),
  });

/** A pace input over `n` sprints with `cells[k]` the items of sprint k; no calendar: calendar days. */
function input(n: number, cells: WorkItem[][]): PaceInput {
  const cols = columns(n);
  const model = {
    groupLevel: 0,
    cardLevel: 0,
    columns: cols,
    groups: [{ item: null, cells: cols.map((_, k) => cells[k] ?? []) }],
    waves: null,
    cycles: [],
    edges: [],
  } as MapModel;
  return {
    model,
    profile: {} as Profile,
    links: { pred: new Map(), succ: new Map() } as unknown as PaceInput['links'],
    asOf: iso(T0 + (n - 1) * 14 * DAY + 3 * DAY),
    calendar: null,
    sprint: n - 1,
    usePoints: true,
    visible: () => true,
  };
}

const fin = (id: number, days: number): FinishedItem => ({ item: workItem(id), closed: id, days });

describe('trendOf', () => {
  it('is the same within a fifth of before, or a day', () => {
    expect(trendOf(10, 12)).toBe('same');
    expect(trendOf(10, 8)).toBe('same');
    expect(trendOf(3, 4)).toBe('same');
    expect(trendOf(10, 13)).toBe('slower');
    expect(trendOf(8, 6)).toBe('faster');
    expect(trendOf(3, 5)).toBe('slower');
  });
});

describe('outliersOf', () => {
  it('keeps items over 1.5 times the percentile, slowest first', () => {
    const list = [fin(1, 4), fin(2, 10), fin(3, 9), fin(4, 14)];
    expect(outliersOf(list, 6).map((f) => f.item.id)).toEqual([4, 2]);
    expect(outliersOf(list, 9)).toEqual([fin(4, 14)]);
    expect(outliersOf(list, 10)).toEqual([]);
    // Exactly 1.5 times is not over it.
    expect(outliersOf([fin(5, 9)], 6)).toEqual([]);
  });
});

describe('timeToFinish', () => {
  it('states no percentile below 5 finished items, and lists them', () => {
    const t = timeToFinish(input(3, [[done(1, 0, 2), done(2, 0, 3)], [done(3, 1, 9)], [done(4, 2, 1)]]));
    expect([t.finished.length, t.p, t.median, t.trend, t.outliers]).toEqual([4, null, null, null, []]);
    expect(headlineParts(t, 'day')).toBeNull();
    expect(timeToFinishSentence(t, 'day')).toBe(
      'Too few finished items to say how long things take (4). #1 t1 (2 days), #2 t2 (3 days), #3 t3 (9 days), #4 t4 (1 day).',
    );
  });

  it('gives the percentile, the median and the outliers from 5 items', () => {
    const cells = [
      [done(1, 0, 2), done(2, 0, 3), done(3, 0, 4)],
      [done(4, 1, 4), done(5, 1, 5), done(6, 1, 20)],
    ];
    const t = timeToFinish(input(2, cells));
    // Nearest rank: the 85th percentile of 2, 3, 4, 4, 5, 20 is the 6th value; the median the 3rd.
    expect([t.p, t.median]).toEqual([20, 4]);
    expect(t.outliers).toEqual([]);
    const more = timeToFinish(
      input(2, [
        [...(cells[0] ?? []), done(7, 0, 3)],
        [...(cells[1] ?? []), done(8, 1, 2)],
      ]),
    );
    expect(more.p).toBe(5);
    expect(more.outliers.map((f) => f.item.id)).toEqual([6]);
    expect(timeToFinishSentence(more, 'day')).toBe(
      '85% of items finish within 5 days of starting · median 3. Took much longer: #6 t6 (20 days).',
    );
  });

  it('compares the last 6 sprints with the 6 before, when both have 5 items', () => {
    // Sprints 0 to 5: items of 8 days; sprints 6 to 11: items of 4 days.
    const cells = Array.from({ length: 12 }, (_, k) => [done(k * 10, k, k < 6 ? 8 : 4)]);
    const t = timeToFinish(input(12, cells));
    expect(t.sprints).toBe(6);
    expect(t.trend).toMatchObject({ before: 8, now: 4, direction: 'faster', sprints: 6, from: 'S1', to: 'S6' });
    expect(trendText(t.trend ?? fail(), t.sprints)).toBe('Last 6 sprints: faster than before (8 → 4).');
    // The earlier sprints with fewer than 5 finished items: no trend.
    const sparse = cells.map((c, k) => (k < 2 ? c : k < 6 ? [] : c));
    expect(timeToFinish(input(12, sparse)).trend).toBeNull();
  });
});

function fail(): never {
  throw new Error('expected a trend');
}
