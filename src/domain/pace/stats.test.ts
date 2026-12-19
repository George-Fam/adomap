import { describe, expect, it } from 'vitest';
import { percentile } from './stats';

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
