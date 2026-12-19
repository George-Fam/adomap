import { describe, expect, it } from 'vitest';
import { workItem } from '../testing/workItem';
import type { MapColumn } from './mapModel';
import { currentIndex } from './sprints';
import { asOfDate, daysSince, isLate } from './workspace';

const columns: MapColumn[] = [
  { path: 'P\\S1', name: 'S1', start: '2026-01-01T00:00:00Z', finish: '2026-01-14T00:00:00Z' },
  { path: 'P\\S2', name: 'S2', start: '2026-01-15T00:00:00Z', finish: '2026-01-28T00:00:00Z' },
  { path: 'P\\S3', name: 'S3', start: '2026-01-29T00:00:00Z', finish: '2026-02-11T00:00:00Z' },
];

describe('asOfDate', () => {
  // The newest change is 2026-01-10, three weeks before the fetch.
  const item = workItem(1, { changed: '2026-01-10T00:00:00Z', target: '2026-01-20T00:00:00Z' });
  const fetchedAt = Date.parse('2026-01-31T12:00:00Z') / 1000;

  it('uses the fetch time, so sprint, staleness and lateness follow it', () => {
    const asOf = asOfDate([item], fetchedAt);
    expect(asOf).toBe('2026-01-31T12:00:00.000Z');
    expect(currentIndex(columns, asOf)).toBe(2);
    expect(daysSince(item.changed, asOf)).toBe(21);
    expect(isLate(item, asOf)).toBe(true);
  });

  it('falls back to the newest change without a fetch time', () => {
    const asOf = asOfDate([item], null);
    expect(asOf).toBe('2026-01-10T00:00:00.000Z');
    expect(currentIndex(columns, asOf)).toBe(0);
    expect(isLate(item, asOf)).toBe(false);
  });

  it('never lies before the newest change, whatever the client clock says', () => {
    const behind = Date.parse('2026-01-10T00:00:00Z') / 1000 - 5;
    expect(asOfDate([item], behind)).toBe('2026-01-10T00:00:00.000Z');
    expect(daysSince(item.changed, asOfDate([item], behind))).toBe(0);
  });

  it('treats a fetch time of zero as unknown', () => {
    expect(asOfDate([item], 0)).toBe('2026-01-10T00:00:00.000Z');
  });

  it('falls back to now with neither', () => {
    expect(asOfDate([], null, new Date('2026-03-01T00:00:00Z'))).toBe('2026-03-01T00:00:00.000Z');
  });
});
