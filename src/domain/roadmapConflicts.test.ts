import { describe, expect, it } from 'vitest';
import { findConflicts, plannedConflict, type Planned } from './roadmapConflicts';

type Span = { first: number; last: number } | null;

const planned = (span: Span, undated: string[] = []): Planned => ({
  paths: new Set([...(span ? [`S${span.first}`, `S${span.last}`] : []), ...undated]),
  dated: span && { from: span.first, lastFrom: span.last, to: span.last + 1 },
});
const spans = (o: Record<number, Span>): Map<number, Planned> =>
  new Map(Object.entries(o).map(([k, v]) => [Number(k), planned(v)]));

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

describe('plannedConflict', () => {
  const span = (from: number, lastFrom: number, to: number): Planned => ({
    paths: new Set([`${from}`, `${lastFrom}`]),
    dated: { from, lastFrom, to },
  });
  it('applies the column rules on a date axis', () => {
    expect(plannedConflict(span(0, 10, 20), span(15, 15, 30))).toBe('same');
    expect(plannedConflict(span(0, 10, 20), span(5, 5, 30))).toBe('before');
    expect(plannedConflict(span(0, 10, 20), span(20, 20, 30))).toBeNull();
  });
  it('claims no order for a sprint without dates, on either side', () => {
    const s1 = planned({ first: 1, last: 1 });
    const u1 = planned(null, ['U1']);
    const u2 = planned(null, ['U2']);
    expect(plannedConflict(u2, u1)).toBeNull();
    expect(plannedConflict(u1, s1)).toBeNull();
    expect(plannedConflict(s1, u1)).toBeNull();
  });
  it('knows two cards in one and the same undated sprint, but not in several', () => {
    const u1 = planned(null, ['U1']);
    expect(plannedConflict(u1, u1)).toBe('same');
    expect(plannedConflict(planned(null, ['U1', 'U2']), u1)).toBeNull();
    expect(plannedConflict(planned(null), u1)).toBe('unplanned');
  });
  it('still judges the dated part of cards that use undated sprints too', () => {
    const pred = planned({ first: 1, last: 3 }, ['U1']);
    expect(plannedConflict(pred, planned({ first: 2, last: 2 }, ['U2']))).toBe('before');
    expect(plannedConflict(pred, planned({ first: 4, last: 4 }, ['U1']))).toBeNull();
  });
});
