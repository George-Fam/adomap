import { describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { after, done, historyOf, inputOf, open, profile, project, snapshot } from '../../testing/paceProject';
import { forecastFrom, forecastNow, forecastPlan, forecastSentence } from './forecast';
import { forecastHint } from './itemForecast';
import { paceUnits } from './teamUnit';
import { allTeamsVelocity, teamVelocities, velocityData } from './velocity';

vi.stubEnv('TZ', 'UTC');

const draw = (s: Snapshot, asOf: string) => {
  const input = inputOf(s, asOf);
  const plan = forecastPlan(input);
  const d = forecastFrom(
    input,
    plan,
    historyOf(
      s,
      plan.boundaries.map((b) => b.instant),
    ),
  );
  if ('note' in d) throw new Error(d.note);
  return d;
};

describe('a whole project', () => {
  const alpha = [1, 2, 3].flatMap((k) => done(`P\\S${k}`, 4, 4));
  const alphaOpen = open(10, 3);

  it('is drawn in count when teams differ, and still combines each team in its own unit by date', () => {
    const beta = [...[1, 2, 3].flatMap((k) => done(`P\\B${k}`, 5, 0)), ...open(12, null)];
    const s = project(beta, [...alpha, ...alphaOpen]);
    const input = inputOf(s, after(3));
    expect(input.units).toMatchObject({ unit: 'count', mixed: true });
    expect(teamVelocities(input)?.map((t) => [t.team, t.unit, t.data.average?.value])).toEqual([
      ['Alpha', 'points', 12],
      ['Beta', 'count', 5],
    ]);
    const all = allTeamsVelocity(input);
    expect(all?.entries.filter((e) => !e.running).map((e) => e.value)).toEqual([9, 9, 9]);
    expect(all?.average?.value).toBe(9);
    const d = draw(s, after(3));
    expect([d.unit, forecastNow(d).left]).toEqual(['count', 22]);
    expect(d.sim?.bands[0]?.mid).toBeCloseTo(22);
    expect(d.teams?.map((t) => [t.team, t.unit, t.left])).toEqual([
      ['Alpha', 'points', 30],
      ['Beta', 'count', 12],
    ]);
    const own = draw(snapshot([...alpha, ...alphaOpen]), after(3));
    expect(own.unit).toBe('points');
    expect(d.teams?.[0]?.sim).toEqual(own.sim);
  });

  const borrowing = (betaDone: WorkItem[], betaOpen: WorkItem[], alphaLeft: WorkItem[]) => {
    const s = project([...betaDone, ...betaOpen], [...alpha, ...alphaLeft]);
    const beta = s.forecast_teams[1]!;
    beta.iterations = beta.iterations.slice(1);
    return s;
  };

  it('gives the open work of a team without enough history in its own unit and in the unit of the pace it uses', () => {
    const d = draw(borrowing(done('P\\B3', 2, 2), open(3, 5), alphaOpen), after(3));
    expect(d.notes.find((n) => n.includes('Beta'))).toMatch(/3 items.*15 pts/);
    expect([d.unit, forecastNow(d).left, d.teams?.[0]?.unit]).toEqual(['points', 45, 'points']);
  });

  it('counts a borrowed item without points as an average finished item of the lending team, and says so', () => {
    const d = draw(borrowing(done('P\\B3', 2, 0), open(20, null), open(1, 3)), after(3));
    expect([d.unit, forecastNow(d).left, d.leftOut]).toEqual(['points', 63, 0]);
    expect(d.teams?.map((t) => [t.team, t.unit, t.left])).toEqual([['Alpha', 'points', 63]]);
    expect(d.notes.join(' ')).toMatch(/20 items without points count as 3 pts each/);
    // Its own estimates stay in use, and its own items without points are still left out by name.
    const own = draw(
      borrowing(done('P\\B3', 2, 2), [...open(3, 5), ...open(1, null)], [...alphaOpen, ...open(2, null)]),
      after(3),
    );
    expect([own.unit, forecastNow(own).left, own.leftOut]).toEqual(['points', 48, 2]);
    expect(own.notes.at(-1)).toMatch(/2 items/);
    const none = draw(borrowing(done('P\\B3', 2, 2), open(3, 5), alphaOpen), after(3));
    expect(none.notes).toHaveLength(1);
  });

  it('stays in points while the project has open points, and is in count when it has only items without', () => {
    const beta = [1, 2, 3].flatMap((k) => done(`P\\B${k}`, 1, 0));
    const some = project([...beta, ...open(20, null)], [...alpha, ...open(1, 3)]);
    expect(paceUnits(some, profile, after(3))).toMatchObject({ unit: 'points', mixed: false });
    expect(draw(some, after(3)).sim?.done50).toBeGreaterThan(20);
    const s = project([...beta, ...open(20, null)], alpha);
    expect(paceUnits(s, profile, after(3))).toMatchObject({ unit: 'count', mixed: true });
    const d = draw(s, after(3));
    expect([d.unit, forecastNow(d).left, d.sim?.done50]).toEqual(['count', 20, 21]);
    expect(forecastSentence(d)).not.toMatch(/Nothing left/);
  });

  it('forecasts a team in points in items when none of its open work has points', () => {
    const d = draw(project(done('P\\B3', 12, 12), [...alpha, ...open(8, null)]), after(3));
    expect([d.unit, forecastNow(d).left, d.sim?.done50]).toEqual(['count', 8, 3]);
  });

  it('stays in points when the other team has too few finished cards to tell', () => {
    const s = project(done('P\\B3', 2, 0), [...alpha, ...alphaOpen]);
    const input = inputOf(s, after(3));
    expect(input.units).toMatchObject({ unit: 'points', mixed: false });
    expect(input.units?.teams.map((t) => t.unit)).toEqual(['points', 'count']);
  });
});

it('says that open work without points is left when a single team in points has nothing else open', () => {
  const s = snapshot([...[1, 2, 3].flatMap((k) => done(`P\\S${k}`, 4, 4)), ...open(5, null)]);
  const d = draw(s, after(3));
  expect([d.unit, forecastNow(d).left, d.leftOut]).toEqual(['points', 0, 5]);
  expect(forecastSentence(d)).toMatch(/5 items/);
  expect(forecastSentence(d)).not.toMatch(/Nothing left/);
  expect(forecastHint(d).text).toBe('no forecast');
});

it('gives a team in points the numbers it had before', () => {
  const s = snapshot([...[1, 2, 3].flatMap((k) => done(`P\\S${k}`, 4, 4)), ...open(5, 8)]);
  const input = inputOf(s, after(3));
  const before = { ...input, units: undefined };
  expect(velocityData(input)).toEqual(velocityData(before));
  expect(forecastPlan(input).sample).toEqual(forecastPlan(before).sample);
});

it('gives a share instead of a date for work that is too far away', () => {
  const past = [1, 2, 3].flatMap((k) => done(`P\\S${k}`, 4, 4));
  const alone = draw(snapshot([...past, ...open(1, 5000)]), after(3));
  expect(forecastSentence(alone)).toMatch(/: less than 50% likely done within the next 100 sprints\./);
  const beta = [...[1, 2, 3].flatMap((k) => done(`P\\B${k}`, 5, 5)), ...open(1, 3)];
  const both = draw(project(beta, [...past, ...open(1, 5000)]), after(3));
  expect(forecastSentence(both)).toMatch(/: less than 50% likely done within the next 100 sprints of each team\. /);
  expect(both.notes.join(' ')).toMatch(/Beta: 3 pts .* 50% likely done by /);
  expect([...both.notes, forecastSentence(both)].join(' ')).not.toMatch(/by not/);
});
