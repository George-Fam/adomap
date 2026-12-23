import { describe, expect, it } from 'vitest';
import { findConflicts, timeConflict, type Span } from './roadmapConflicts';

const spans = (o: Record<number, Span>): Map<number, Span> =>
  new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));

describe('findConflicts', () => {
  it('flags a successor in the sprint the predecessor ends', () => {
    const s = spans({ 1: { first: 0, last: 2 }, 2: { first: 2, last: 3 } });
    expect(findConflicts([[1, 2]], s)).toEqual([{ pred: 1, succ: 2, kind: 'same' }]);
  });
  it('flags a successor that starts before the predecessor ends', () => {
    const s = spans({ 1: { first: 1, last: 3 }, 2: { first: 0, last: 1 } });
    expect(findConflicts([[1, 2]], s)).toEqual([{ pred: 1, succ: 2, kind: 'before' }]);
  });
  it('accepts a successor planned after the predecessor', () => {
    const s = spans({ 1: { first: 0, last: 1 }, 2: { first: 2, last: 2 } });
    expect(findConflicts([[1, 2]], s)).toEqual([]);
  });
  it('flags a predecessor with no sprint when the successor has one', () => {
    const s = spans({ 1: null, 2: { first: 1, last: 1 } });
    expect(findConflicts([[1, 2]], s)).toEqual([{ pred: 1, succ: 2, kind: 'unplanned' }]);
  });
  it('ignores a successor with no sprint', () => {
    const s = spans({ 1: { first: 1, last: 1 }, 2: null, 3: null });
    expect(
      findConflicts(
        [
          [1, 2],
          [3, 2],
        ],
        s,
      ),
    ).toEqual([]);
  });
  it('ignores cards the Roadmap does not show', () => {
    const s = spans({ 2: { first: 0, last: 0 } });
    expect(
      findConflicts(
        [
          [1, 2],
          [2, 9],
        ],
        s,
      ),
    ).toEqual([]);
  });
});

describe('timeConflict', () => {
  const span = (from: number, lastFrom: number, to: number) => ({ from, lastFrom, to });
  it('applies the column rules on a date axis', () => {
    expect(timeConflict(span(0, 10, 20), span(15, 15, 30))).toBe('same');
    expect(timeConflict(span(0, 10, 20), span(5, 5, 30))).toBe('before');
    expect(timeConflict(span(0, 10, 20), span(20, 20, 30))).toBeNull();
    expect(timeConflict(null, span(20, 20, 30))).toBe('unplanned');
    expect(timeConflict(span(0, 10, 20), null)).toBeNull();
  });
});
