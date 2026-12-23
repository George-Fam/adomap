import { renderToString } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MapColumn } from '../../domain/mapModel';
import { workItem } from '../../testing/workItem';
import { activeSnoozes, changeOption, isSnoozed, sprintOption, useToday, weeksOption, withSnooze } from './snooze';

vi.stubEnv('TZ', 'UTC');

const S1: MapColumn = { path: 'P\\S1', name: 'S1', start: '2026-01-05T00:00:00Z', finish: '2026-01-16T00:00:00Z' };
const S2: MapColumn = { path: 'P\\S2', name: 'S2', start: '2026-01-19T00:00:00Z', finish: '2026-01-30T00:00:00Z' };
const LATER: MapColumn = { path: 'P\\Later', name: 'Later', start: null, finish: null };
const NOW = '2026-01-10T15:00:00Z';

describe('snooze', () => {
  it('until next sprint ends on its first day', () => {
    const { kind, snooze } = sprintOption([S1, S2, LATER], NOW);
    expect([kind, snooze?.until]).toEqual(['sprint', '2026-01-19T00:00:00.000Z']);
    const it1 = workItem(1);
    expect(snooze && isSnoozed(snooze, it1, '2026-01-18T23:59:00Z')).toBe(true);
    expect(snooze && isSnoozed(snooze, it1, '2026-01-19T00:00:00Z')).toBe(false);
  });

  it('without a later dated sprint goes to the day after the current one, or is not offered', () => {
    const last = sprintOption([S1, S2, LATER], '2026-01-20T00:00:00Z');
    expect([last.kind, last.snooze?.until]).toEqual(['sprintEnd', '2026-01-31T00:00:00.000Z']);
    expect(sprintOption([S1, LATER], '2026-02-20T00:00:00Z').snooze).toBeNull();
  });

  it('for 2 weeks ends at the start of the day, two weeks on', () => {
    expect(weeksOption(NOW).snooze?.until).toBe('2026-01-24T00:00:00.000Z');
  });

  it('counts from the real day, whatever the time of the loaded data', () => {
    vi.useFakeTimers({ now: new Date('2026-02-10T15:00:00Z') });
    let day = '';
    const Probe = () => {
      day = useToday();
      return null;
    };
    renderToString(createElement(Probe));
    vi.useRealTimers();
    const { snooze } = weeksOption(day);
    expect(snooze?.until).toBe('2026-02-24T00:00:00.000Z');
    expect(snooze && isSnoozed(snooze, workItem(1), day)).toBe(true);
  });

  it('until it changes ends with any other changed date', () => {
    const before = workItem(1, { changed: '2026-01-02T00:00:00Z' });
    const snooze = changeOption(before).snooze;
    expect(snooze && isSnoozed(snooze, before, '2027-01-01T00:00:00Z')).toBe(true);
    expect(snooze && isSnoozed(snooze, { ...before, changed: '2026-01-11T00:00:00Z' }, NOW)).toBe(false);
    expect(snooze && isSnoozed(snooze, { ...before, changed: null }, NOW)).toBe(false);
    expect(changeOption(workItem(2)).snooze).toBeNull();
  });

  it('forgets ended snoozes on the next change, but not those of items it cannot see', () => {
    const byId = new Map([1, 2, 3].map((id) => [id, workItem(id)]));
    const until = (day: string) => ({ kind: 'weeks', until: `2026-01-${day}T00:00:00Z`, changed: null }) as const;
    const all = { 1: until('09'), 2: until('20'), 9: until('09') };
    expect([...activeSnoozes(all, byId, NOW).keys()]).toEqual([2]);
    expect(Object.keys(withSnooze(all, 3, until('24'), byId, NOW))).toEqual(['2', '3', '9']);
    expect(Object.keys(withSnooze(all, 2, null, byId, NOW))).toEqual(['9']);
  });
});
