import { describe, expect, it } from 'vitest';
import { bandScale, barsLayout, dayTicks, labelEvery, linearScale, percentile, placeTip, truncate } from './layout';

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

describe('percentile', () => {
  it('takes the nearest rank', () => {
    const v = [9, 1, 5, 3, 7, 2, 4, 6, 8, 10];
    expect(percentile(v, 85)).toBe(9);
    expect(percentile(v, 50)).toBe(5);
    expect(percentile(v, 100)).toBe(10);
    expect(percentile([4], 85)).toBe(4);
    expect(percentile([], 85)).toBeNull();
  });
});
