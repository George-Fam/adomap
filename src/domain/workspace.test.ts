import { describe, expect, it } from 'vitest';
import { workItem } from '../testing/workItem';
import type { MapColumn } from './mapModel';
import { currentIndex } from './sprints';
import type { Profile } from '../api/generated/Profile';
import { asOfDate, daysSince, isBlocked, isLate, tellsBlocked, openedView, savedView } from './workspace';

const columns: MapColumn[] = [
  { path: 'P\\S1', name: 'S1', start: '2026-01-01T00:00:00Z', finish: '2026-01-14T00:00:00Z' },
  { path: 'P\\S2', name: 'S2', start: '2026-01-15T00:00:00Z', finish: '2026-01-28T00:00:00Z' },
  { path: 'P\\S3', name: 'S3', start: '2026-01-29T00:00:00Z', finish: '2026-02-11T00:00:00Z' },
];

describe('asOfDate', () => {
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

describe('isBlocked', () => {
  const profile = (flag: string | null, states: string[] = []): Profile =>
    ({ blocked_states: states, fields: { blocked_flag: flag } }) as unknown as Profile;

  it('is blocked by a blocked state or by the blocked flag field', () => {
    const p = profile('Custom.Stuck', ['Waiting']);
    expect(isBlocked(workItem(1, { state: 'Waiting' }), p)).toBe(true);
    expect(isBlocked(workItem(2, { state: 'Active', blocked_flag: true }), p)).toBe(true);
    expect(isBlocked(workItem(3, { state: 'Active' }), p)).toBe(false);
    expect(tellsBlocked(profile('Custom.Stuck'))).toBe(true);
  });

  it('ignores the flag when the profile names no flag field', () => {
    expect(isBlocked(workItem(1, { blocked_flag: true }), profile(null))).toBe(false);
    expect(tellsBlocked(profile(null))).toBe(false);
  });
});

describe('saved views', () => {
  it('opens Roadmap for a saved Map view', () => {
    expect(openedView(savedView('map'))).toEqual({ view: 'roadmap' });
  });

  it('opens Attention with the Held up filter for a saved Blockers view', () => {
    expect(openedView(savedView('blockers'))).toEqual({ view: 'attention', filter: 'heldUp' });
  });

  it('opens a current view as saved, and Overview for none or an unknown one', () => {
    expect(openedView(savedView('waves'))).toEqual({ view: 'waves' });
    expect(openedView(savedView(undefined))).toEqual({ view: 'overview' });
    expect(openedView(savedView('toString'))).toEqual({ view: 'overview' });
  });
});
