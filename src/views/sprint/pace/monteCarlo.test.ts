import { describe, expect, it } from 'vitest';
import type { MapColumn } from '../../../domain/mapModel';
import { futureSprints, simulate } from './monteCarlo';

describe('simulate', () => {
  it('is deterministic for a seed', () => {
    const v = [4, 2, 5, 10, 11, 8, 12];
    expect(simulate(60, v, { seed: 7 })).toEqual(simulate(60, v, { seed: 7 }));
    expect(simulate(60, v, { seed: 7 })).not.toEqual(simulate(60, v, { seed: 8 }));
  });

  it('gives exact percentiles for a constant velocity', () => {
    const r = simulate(12, [5, 5, 5]);
    expect(r?.done50).toBe(3);
    expect(r?.done85).toBe(3);
    expect(r?.sample).toBe(3);
    expect(r?.bands.map((b) => b.mid)).toEqual([12, 7, 2, 0]);
    expect(r?.bands.map((b) => b.low)).toEqual([12, 7, 2, 0]);
  });

  it('lands the 50% and 85% outcomes where the odds say', () => {
    // Done after 1 sprint with odds 1/3 (a 9), after 2 with 5/9, after 3 always (3 + 3 + 3).
    const r = simulate(9, [3, 3, 9], { runs: 4000 });
    expect(r?.done50).toBe(2);
    expect(r?.done85).toBe(3);
    expect(r?.bands[1]).toEqual({ low: 0, mid: 6, high: 6 });
    expect(r?.bands).toHaveLength(4);
  });

  it('scales the first draw by the share of the running sprint left', () => {
    expect(simulate(10, [10], { firstFraction: 0.5 })?.done85).toBe(2);
  });

  it('has no forecast without a velocity above 0, and stops at the cap', () => {
    expect(simulate(10, [])).toBeNull();
    expect(simulate(10, [0, 0, 0])).toBeNull();
    const r = simulate(1000, [1], { maxSprints: 20 });
    expect(r?.done50).toBeNull();
    expect(r?.bands).toHaveLength(21);
  });
});

describe('futureSprints', () => {
  const col = (n: number, start: string, finish: string): MapColumn => ({
    path: `P\\Sprint ${n}`,
    name: `Sprint ${n}`,
    start,
    finish,
  });
  const columns = [
    col(1, '2026-01-05', '2026-01-16'),
    col(2, '2026-01-19', '2026-01-30'),
    col(3, '2026-02-02', '2026-02-13'),
    { path: null, name: 'Unplanned', start: null, finish: null },
  ];

  it('starts with the running sprint, then extrapolates by the usual length', () => {
    const f = futureSprints(columns, new Date(2026, 1, 9, 0, 0).toISOString(), 3);
    expect(f.lengthDays).toBe(14);
    expect(f.firstFraction).toBeCloseTo(5 / 12);
    expect(f.sprints.map((s) => [s.name, s.extrapolated])).toEqual([
      ['Sprint 3', false],
      ['Sprint 4', true],
      ['Sprint 5', true],
    ]);
    expect(f.sprints[1]?.end).toBe(new Date(2026, 1, 28).getTime());
  });
});
