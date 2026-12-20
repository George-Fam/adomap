import { describe, expect, it } from 'vitest';
import { emptySummary, type Summary } from '../../domain/sprintReview';
import { summaryBarModel } from './summaryBar';

const summary = (o: Partial<Record<keyof Summary, [number, number]>>): Summary => {
  const s = emptySummary();
  for (const [k, [count, points]] of Object.entries(o)) s[k as keyof Summary] = { count, points };
  return s;
};

describe('summaryBarModel', () => {
  it('totals the committed buckets and leaves removed out', () => {
    const m = summaryBarModel(summary({ done: [2, 8], late: [1, 3], blocked: [1, 5], removed: [2, 4] }), true);
    expect(m.total).toBe(16);
    expect(m.items).toBe(4);
  });

  it('draws one segment per non-empty committed bucket, as shares of the total', () => {
    const m = summaryBarModel(summary({ done: [1, 6], inProgress: [1, 0], notStarted: [2, 2] }), true);
    expect(m.segments.map((g) => [g.bucket, g.percent])).toEqual([
      ['done', 75],
      ['notStarted', 25],
    ]);
  });

  it('counts items instead of points without a points field', () => {
    const m = summaryBarModel(summary({ done: [3, 0], inProgress: [1, 0] }), false);
    expect(m.total).toBe(4);
    expect(m.segments.map((g) => [g.bucket, g.value])).toEqual([
      ['done', 3],
      ['inProgress', 1],
    ]);
  });

  it('always lists the four main buckets, marking the empty ones', () => {
    const m = summaryBarModel(summary({ done: [1, 2] }), true);
    expect(m.legend.map((e) => [e.bucket, e.zero])).toEqual([
      ['done', false],
      ['inProgress', true],
      ['blocked', true],
      ['notStarted', true],
    ]);
  });

  it('an item without points is not an empty bucket', () => {
    const m = summaryBarModel(summary({ blocked: [1, 0] }), true);
    expect(m.legend.find((e) => e.bucket === 'blocked')?.zero).toBe(false);
  });

  it('shows Done late and Removed only when they hold something', () => {
    expect(summaryBarModel(summary({ done: [1, 1] }), true).chips).toEqual([]);
    const m = summaryBarModel(summary({ late: [1, 3], removed: [1, 0] }), true);
    expect(m.chips.map((c) => [c.bucket, c.value, c.count])).toEqual([
      ['late', 3, 1],
      ['removed', 0, 1],
    ]);
  });

  it('has no segments when nothing is committed', () => {
    expect(summaryBarModel(summary({ removed: [2, 5] }), true).segments).toEqual([]);
  });
});
