import { describe, expect, it } from 'vitest';
import {
  bandScale,
  barsLayout,
  dayTicks,
  labelEvery,
  linearScale,
  placeTip,
  thinLabels,
  timeTicks,
  truncate,
} from './layout';

describe('barsLayout', () => {
  const keys = ['a', 'b'];
  const x = bandScale(keys, 100, 0);
  const y = linearScale(10, 100);

  it('puts series side by side when grouped', () => {
    const bars = barsLayout([{ values: [4, 8] }, { values: [2, 0] }], keys, x, y, 'grouped');
    expect(bars).toHaveLength(4);
    const [first, second] = bars;
    expect(second?.x).toBeGreaterThan((first?.x ?? 0) + (first?.width ?? 0) - 0.001);
    expect(second?.height).toBeGreaterThan(first?.height ?? 0);
  });

  it('stacks on top of each other and ignores negatives', () => {
    const bars = barsLayout([{ values: [4, 6, -3] }], ['a'], bandScale(['a'], 50, 0), y, 'stacked');
    const [low, high, neg] = bars;
    expect(low?.y).toBeCloseTo((high?.y ?? 0) + (high?.height ?? 0));
    expect(neg?.height).toBe(0);
    expect(neg?.value).toBe(0);
    expect(low?.x).toBe(high?.x);
  });
});

describe('ticks and labels', () => {
  it('thins day ticks and band labels', () => {
    const start = new Date(2026, 0, 1);
    expect(dayTicks(start, new Date(2026, 0, 10), 20)).toHaveLength(10);
    expect(dayTicks(start, new Date(2026, 0, 28), 8).length).toBeLessThanOrEqual(8);
    expect(labelEvery(30, 70)).toBe(3);
    expect(labelEvery(100, 70)).toBe(1);
    expect(truncate('Sprint 12 long', 8)).toBe('Sprint …');
  });
});

describe('time ticks', () => {
  const day = (d: Date): string => `${d.getMonth() + 1}/${d.getDate()}`;

  it('never puts two ticks on a day, and has one for a range within a day', () => {
    const at = new Date(2026, 11, 7, 9);
    // One item: a range of a few hours drawn 600 px wide.
    expect(timeTicks(at, new Date(2026, 11, 7, 15), 600, 51)).toEqual([at]);
    const week = timeTicks(new Date(2026, 11, 6, 12), new Date(2026, 11, 13, 12), 2000, 51).map(day);
    expect(week).toEqual(['12/7', '12/8', '12/9', '12/10', '12/11', '12/12', '12/13']);
  });

  it('keeps an even step across a month end, wide enough for the labels', () => {
    const ticks = timeTicks(new Date(2026, 9, 20), new Date(2026, 10, 20), 400, 51);
    const gaps = ticks.slice(1).map((d, i) => Math.round((d.getTime() - (ticks[i] as Date).getTime()) / 86_400_000));
    // 31 days on 400 px: about 13 px a day, so 51 px labels need 4 days: a step of 7.
    expect(new Set(gaps)).toEqual(new Set([7]));
    expect(ticks.map(day)).toEqual(['10/20', '10/27', '11/3', '11/10', '11/17']);
    expect(dayTicks(new Date(2026, 9, 29), new Date(2026, 10, 4), 4).map(day)).toEqual([
      '10/29',
      '10/31',
      '11/2',
      '11/4',
    ]);
  });

  it('thins labels that would overlap the one shown before', () => {
    expect(thinLabels([0, 30, 60, 90], [40, 40, 40, 40])).toEqual([true, false, true, false]);
    expect(thinLabels([0, 50, 100], [40, 40, 40])).toEqual([true, true, true]);
  });
});

describe('placeTip', () => {
  const tip = { width: 100, height: 40 };
  const bounds = { width: 300, height: 200 };
  it('goes above the anchor and flips below at the top', () => {
    expect(placeTip({ x: 150, y: 100 }, tip, bounds)).toEqual({ left: 100, top: 50 });
    expect(placeTip({ x: 150, y: 20 }, tip, bounds).top).toBe(30);
  });
  it('stays inside the bounds sideways', () => {
    expect(placeTip({ x: 5, y: 100 }, tip, bounds).left).toBe(0);
    expect(placeTip({ x: 299, y: 100 }, tip, bounds).left).toBe(200);
  });
});
