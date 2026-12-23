import { describe, expect, it, vi } from 'vitest';
import type { KeptItem } from '../../api/generated/KeptItem';
import type { Snapshot } from '../../api/generated/Snapshot';
import { after, done, historyOf, inputOf, open, profile, project, randomProject } from '../../testing/paceProject';
import { forecastEnd, forecastFrom, lastDay } from '../pace/forecast';
import type { ForecastBase } from '../pace/itemForecast';
import { calendarDays, localDayStart } from '../sprints';
import { keptItems } from './changes';
import { forecastSetup, outcomeOf, splitDays, type Outcome } from './forecastChange';

vi.stubEnv('TZ', 'UTC');

const setupOf = (s: Snapshot, asOf: string) => {
  const input = inputOf(s, asOf);
  const base = {
    ...input,
    forecastTeams: input.teams,
    byId: new Map(s.items.map((it) => [it.id, it])),
  } as unknown as ForecastBase;
  return forecastSetup(base, s.items);
};
const keep = (s: Snapshot): KeptItem[] => keptItems(s.items, () => true, profile, inputOf(s, after(4)).teams?.owner);

describe('forecast without a history request', () => {
  it('gives the date of the pace charts for the same items', () => {
    let dates = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const { s, asOf } = randomProject(seed);
      const setup = setupOf(s, asOf);
      // The charts leave removed work out too; both read the same level here.
      const chart = forecastFrom(
        setup.input,
        setup.plan,
        historyOf(
          s,
          setup.plan.boundaries.map((b) => b.instant),
        ),
      );
      const { outcome } = outcomeOf(setup, keep(s));
      if ('note' in chart || !chart.sim || setup.plan.sample.length < 3) {
        expect(outcome.kind).not.toBe('date');
        continue;
      }
      if (chart.sim.done50 === null) expect(outcome.kind).toBe('beyond');
      else {
        dates += 1;
        const at = outcome.kind === 'date' ? localDayStart(outcome.day) : null;
        expect(calendarDays(at ?? 0, lastDay(forecastEnd(chart, chart.sim.done50)))).toBe(0);
      }
    }
    expect(dates).toBeGreaterThan(20);
  });

  it('puts finished work under item changes and a new finished sprint under history', () => {
    const closed = ['S1', 'S2', 'S3', 'S4'].flatMap((n) => done(`P\\${n}`, 4, 4));
    const work = open(30, 3);
    const before = project([], [...closed, ...work]);
    const half = project([], [...closed, ...work.slice(0, 14)]);
    const was = outcomeOf(setupOf(before, after(4)), keep(before)).outcome;
    const now = outcomeOf(setupOf(half, after(4)), keep(half)).outcome;
    const same = outcomeOf(setupOf(half, after(4)), keep(before)).outcome;
    const items = splitDays(was, same, now);
    expect(items?.history).toBe(0);
    expect(items?.items).toBeLessThan(0);
    const later = setupOf(before, after(6));
    const idle = outcomeOf(later, keep(before)).outcome;
    const waited = splitDays(was, idle, idle);
    expect(waited?.items).toBe(0);
    expect(waited?.history).toBeGreaterThan(0);
  });

  it('cannot assess without enough finished sprints, and splits only between two dates', () => {
    const s = project([], [...done('P\\S1', 4, 4), ...open(3, 3)]);
    expect(outcomeOf(setupOf(s, after(1)), keep(s)).outcome).toEqual({
      kind: 'none',
      why: '3 finished sprints with dates are needed, there is 1.',
    });
    const a: Outcome = { kind: 'date', day: '2027-04-17' };
    const b: Outcome = { kind: 'date', day: '2027-04-22' };
    const c: Outcome = { kind: 'date', day: '2027-05-01' };
    expect(splitDays(a, b, c)).toEqual({ total: 14, items: 9, history: 5 });
    expect(splitDays(a, { kind: 'beyond' }, c)).toBeNull();
  });
});
