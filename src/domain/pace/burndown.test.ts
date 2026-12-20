import { describe, expect, it } from 'vitest';
import { idealLine, type BurndownPoint } from './burndown';

/** A burndown point `x` of 4 with `left` open points (null: not reached); the ideal share falls evenly. */
const pt = (x: number, left: number | null): BurndownPoint => ({
  x,
  boundary: x,
  label: `Day ${x}`,
  day: null,
  title: '',
  off: false,
  folded: 0,
  sofar: false,
  remaining: left === null ? null : { ready: left, progress: 0, blocked: 0 },
  events: null,
  ideal: 1 - x / 4,
});

describe('idealLine', () => {
  it('goes from the start to zero over the whole sprint', () => {
    const { start, at } = idealLine([pt(0, 20), pt(1, 15), pt(2, 10), pt(3, 5), pt(4, 0)]);
    expect(start).toBe(20);
    expect([0, 1, 2, 3, 4].map((x) => at(pt(x, 0)))).toEqual([20, 15, 10, 5, 0]);
  });

  it('starts at the first point with data when the history starts after the sprint, down to zero at its end', () => {
    const { start, at } = idealLine([pt(0, null), pt(1, null), pt(2, 12), pt(3, 9), pt(4, 3)]);
    expect(start).toBe(12);
    expect(at(pt(0, null))).toBeNull();
    expect(at(pt(1, null))).toBeNull();
    expect([2, 3, 4].map((x) => at(pt(x, 0)))).toEqual([12, 6, 0]);
  });

  it('is flat at zero without any data', () => {
    const { start, at } = idealLine([pt(0, null), pt(1, null)]);
    expect(start).toBe(0);
    expect(at(pt(1, null))).toBeNull();
  });
});
