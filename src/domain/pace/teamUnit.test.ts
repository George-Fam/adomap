import { describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { Profile } from '../../api/generated/Profile';
import { after, done, inputOf, iso, open, profile, project, snapshot, sprints } from '../../testing/paceProject';
import { paceUnits, unitWhy, whyText, withTeamUnit } from './teamUnit';
import { velocityData } from './velocity';

vi.stubEnv('TZ', 'UTC');

const DAY = 86_400_000;

const team = (...counts: [number, number][]) =>
  snapshot(counts.flatMap(([n, pointed], i) => done(`P\\S${i + 1}`, n, pointed)));
const unitAfter = (s: Snapshot, k: number) => paceUnits(s, profile, after(k)).unit;

describe('the unit of a team', () => {
  it('is points for a team that estimates, count for one that does not', () => {
    const a = paceUnits(team([4, 4], [4, 4], [4, 3]), profile, after(3));
    expect(a).toMatchObject({ unit: 'points', mixed: false, teams: [{ team: 'Alpha' }] });
    expect(whyText(a.teams[0]!)).toBe('Automatic: 91% of the last 12 finished cards have points');
    const b = paceUnits(team([4, 1], [4, 2], [4, 1]), profile, after(3));
    expect(b.unit).toBe('count');
    expect(whyText(b.teams[0]!)).toBe('Automatic: 33% of the last 12 finished cards have points');
  });

  it('is count with too little history, and without a points field', () => {
    const few = team([3, 3], [3, 3], [3, 3]);
    expect(paceUnits(few, profile, after(3)).teams[0]).toMatchObject({
      unit: 'count',
      why: { kind: 'few', finished: 9 },
    });
    const none = { ...profile, fields: { points: null } } as unknown as Profile;
    expect(paceUnits(few, none, after(3)).teams[0]).toMatchObject({ unit: 'count', why: { kind: 'no-field' } });
  });

  it('reads the last six finished sprints only, not the running one', () => {
    const s = team([20, 0], [2, 2], [2, 2], [2, 2], [2, 2], [2, 2], [2, 2], [9, 0]);
    expect(unitAfter(s, 6)).toBe('count');
    expect(paceUnits(s, profile, after(7)).teams[0]?.why).toEqual({
      kind: 'share',
      from: 'sprints',
      pointed: 12,
      finished: 12,
    });
  });

  it('does not flip near the limit: points start at 80% and stop under 70%', () => {
    const s = team([20, 16], [20, 14], [20, 12], [20, 11], [20, 19], [20, 21]);
    const share = (k: number) => {
      const why = paceUnits(s, profile, after(k)).teams[0]?.why;
      return why?.kind === 'share' ? Math.floor((why.pointed * 100) / why.finished) : null;
    };
    expect([1, 2, 3, 4, 5, 6].map(share)).toEqual([80, 75, 70, 66, 72, 76]);
    expect([1, 2, 3, 4, 5, 6].map((k) => unitAfter(s, k))).toEqual([
      'points',
      'points',
      'points',
      'count',
      'count',
      'count',
    ]);
    expect(whyText(paceUnits(s, profile, after(2)).teams[0]!)).toMatch(/75% .*70%$/);
    expect(whyText(paceUnits(s, profile, after(5)).teams[0]!)).toMatch(/72% .*80%$/);
  });
});

describe('a team without a finished sprint with dates', () => {
  const undated = sprints('S', 3).map((i) => ({ ...i, start: null, finish: null }));
  const now = '2026-06-03T12:00:00Z';
  const closed = (weeksAgo: number, n: number, pointed: number): WorkItem[] =>
    done('P\\S1', n, pointed).map((it) => ({ ...it, closed: iso(Date.parse(now) - weeksAgo * 7 * DAY) }));
  const of = (items: WorkItem[], asOf = now) => paceUnits(snapshot(items, { iterations: undated }), profile, asOf);

  it('is judged by the items it completed in the last 12 weeks', () => {
    const units = of([...closed(20, 30, 0), ...closed(6, 6, 6), ...closed(2, 6, 6)]);
    expect(units.teams[0]).toMatchObject({
      unit: 'points',
      why: { kind: 'share', from: 'weeks', pointed: 12, finished: 12 },
    });
    expect(of(closed(3, 9, 9)).teams[0]).toMatchObject({ unit: 'count', why: { kind: 'few', from: 'weeks' } });
    expect(of(closed(3, 10, 7)).unit).toBe('count');
  });

  it('keeps its unit between 70% and 80%, and changes it only when a week ends', () => {
    const items = [...closed(5, 10, 8), ...closed(2, 10, 7)];
    expect(of(items).teams[0]).toMatchObject({ unit: 'points', why: { pointed: 15, finished: 20 } });
    expect(of(closed(2, 20, 15)).unit).toBe('count');
    expect(of([...items, ...closed(0, 20, 0)]).unit).toBe('points');
  });

  it("takes the items in the team's own sprints before those of teams in the same area", () => {
    const others = closed(3, 30, 0).map((it) => ({ ...it, iteration: 'P\\Other 1' }));
    expect(of([...closed(3, 12, 12), ...others]).teams[0]).toMatchObject({ unit: 'points', why: { finished: 12 } });
    expect(of([...others, ...open(1, 3)]).teams[0]).toMatchObject({ unit: 'count', why: { finished: 30 } });
  });

  it('counts every item of a week in which thousands were completed', () => {
    const units = of(closed(3, 15_000, 13_500));
    expect(units.teams[0]).toMatchObject({ unit: 'points', why: { from: 'weeks', pointed: 13_500, finished: 15_000 } });
  });

  it('is judged by all completed items when none has a completion date', () => {
    const units = of(done('P\\S1', 30, 30));
    expect(units.teams[0]).toMatchObject({ unit: 'points', why: { from: 'all', pointed: 30, finished: 30 } });
  });
});

it('follows a unit chosen for the team, whatever its cards say, until it is automatic again', () => {
  const s = team([4, 1], [4, 2], [4, 1]);
  const chosen = withTeamUnit({}, 'alpha ', 'points');
  const units = paceUnits(s, profile, after(3), chosen);
  expect(units.teams).toEqual([{ team: 'Alpha', unit: 'points', auto: 'count', why: { kind: 'chosen' }, perItem: 1 }]);
  expect(units.unit).toBe('points');
  expect(withTeamUnit(chosen, 'Alpha', null)).toEqual({});
});

describe('the unit of a whole project', () => {
  it('does not claim that teams were compared when none has enough finished cards', () => {
    const units = paceUnits(project(done('P\\B3', 2, 0), done('P\\S3', 2, 2)), profile, after(3));
    expect(units).toMatchObject({ unit: 'count', mixed: false });
    expect(unitWhy(units)).not.toMatch(/All teams/);
  });

  it('is count when teams differ, and points while a team has too few finished cards to tell', () => {
    const alpha = [1, 2, 3].flatMap((k) => done(`P\\S${k}`, 4, 4));
    const beta = [1, 2, 3].flatMap((k) => done(`P\\B${k}`, 5, 0));
    expect(paceUnits(project(beta, alpha), profile, after(3))).toMatchObject({ unit: 'count', mixed: true });
    const few = project([...done('P\\B3', 1, 0), ...open(20, null)], [...alpha, ...open(1, 3)]);
    expect(paceUnits(few, profile, after(3))).toMatchObject({ unit: 'points', mixed: false });
    const noPoints = project([...done('P\\B3', 1, 0), ...open(20, null)], alpha);
    expect(paceUnits(noPoints, profile, after(3))).toMatchObject({ unit: 'count', mixed: true });
  });
});

it('leaves external dependencies out of the choice, but not out of the count', () => {
  const waits = (iteration: string, n: number) => done(iteration, n, 0).map((it) => ({ ...it, item_type: 'Wait' }));
  const items = [1, 2, 3].flatMap((k) => [...done(`P\\S${k}`, 4, 4), ...waits(`P\\S${k}`, 6)]);
  expect(paceUnits(snapshot(items), profile, after(3))).toMatchObject({
    unit: 'points',
    teams: [{ why: { pointed: 12, finished: 12 } }],
  });
  const count = { ...inputOf(snapshot(items), after(3)), units: undefined, usePoints: false };
  expect(
    velocityData(count)
      .entries.map((e) => e.value)
      .slice(0, 3),
  ).toEqual([10, 10, 10]);
});
