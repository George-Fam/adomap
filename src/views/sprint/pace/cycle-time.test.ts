import { describe, expect, it } from 'vitest';
import { agingAxisTop } from './cycle-time';

describe('agingAxisTop', () => {
  it('is three times the percentile of finished items', () => {
    expect(agingAxisTop([2, 3, 5, 6], 4)).toBe(12);
  });

  it('stays at three times the percentile when most items are older', () => {
    expect(agingAxisTop([3, 75, 78, 90], 8)).toBe(24);
  });

  it('uses the 90th percentile of the ages without a percentile, with a floor of 4', () => {
    expect(agingAxisTop([1, 2], null)).toBe(4);
    expect(agingAxisTop([20, 30, 90], null)).toBe(90);
  });
});
