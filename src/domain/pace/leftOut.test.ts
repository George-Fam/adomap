import { expect, it, vi } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { historyOf, inputOf, profile, randomProject } from '../../testing/paceProject';
import { forecast, teamsForecast } from '../../views/rollup/model';
import { cardWorkFinder, countedGroups } from './progress';
import { buildMap } from '../mapModel';
import { columnEnd, columnStart, isFinished } from '../sprints';
import { forecastFrom, forecastItem, forecastNow, forecastPlan, subtree, type Forecast } from './forecast';
import type { PaceInput } from './input';
import { countedInput } from './points';
import { perItemOf } from './teamUnit';
import { allTeamsVelocity, teamVelocities } from './velocity';

vi.stubEnv('TZ', 'UTC');

const isExternal = (it: WorkItem): boolean => profile.dependency_types.includes(it.item_type);
const isOpen = (it: WorkItem): boolean => it.state_category !== 'completed' && it.state_category !== 'removed';
// What an item counts for in points: its estimate, or the lending team's average when its team borrows the pace.
type Worth = (it: WorkItem) => number;
const worthIn =
  (input: PaceInput, moved: readonly { team: string }[] = [], lender = input.teams?.fallback ?? ''): Worth =>
  (it) => {
    const { fallback = '', owner } = input.teams ?? {};
    if (isExternal(it)) return it.points ?? 0;
    const lent = moved.some((m) => m.team === (owner?.get(it.id) ?? fallback));
    return it.points || (lent ? (perItemOf(input.units, lender) ?? 0) : 0);
  };
const total = (items: readonly WorkItem[], worth: Worth, count: boolean): number =>
  Math.round(1e6 * (count ? items.length : items.reduce((n, it) => n + worth(it), 0))) / 1e6;
const sumOf = (text: string, each: RegExp): number => [...text.matchAll(each)].reduce((n, m) => n + Number(m[1]), 0);
const round = (n: number): number => Math.round(1e6 * n) / 1e6;

it('names every open item a forecast leaves out, no more and no less', () => {
  const seen = {
    forecasts: 0,
    estimates: 0,
    named: 0,
    compared: 0,
    inTotal: 0,
    assumed: 0,
    external: 0,
    none: 0,
    otherLender: 0,
  };
  for (let seed = 1; seed <= 120; seed++) {
    const { s, asOf, epic } = randomProject(seed);
    const base = countedInput(inputOf(s, asOf), s.items);
    const types = profile.levels[base.model.cardLevel]?.types ?? [];
    const stories = s.items.filter((it) => types.includes(it.item_type) && isOpen(it));
    const plan = forecastPlan(base);
    const history = historyOf(
      s,
      plan.boundaries.map((b) => b.instant),
    );
    const check = (name: string, visible: (id: number) => boolean, scope?: number): Forecast | null => {
      const input = { ...base, visible };
      const own = forecastPlan(input);
      const item = { id: scope ?? 0, label: 'Epic', state: 'New', category: 'proposed' } as const;
      const d = scope ? forecastItem(input, own, history, item) : forecastFrom(input, own, history);
      if ('note' in d) return null;
      const under = scope ? subtree(history.snapshots.at(-1)?.items ?? [], scope) : null;
      const open = stories.filter((it) => visible(it.id) && (!under || under.has(it.id)));
      const worth = worthIn(input, own.teams?.moved);
      // In points, an external dependency is neither estimated nor missing an estimate.
      const pointed = (items: readonly WorkItem[]): number =>
        items.filter((it) => worth(it) > 0 || isExternal(it)).length;
      const inQueue = (team: string): WorkItem[] => open.filter((it) => own.teams?.owner(it.id) === team);
      const counted = d.teams
        ? d.teams.reduce((n, t) => n + (t.unit === 'count' ? t.left : pointed(inQueue(t.team))), 0)
        : d.unit === 'count'
          ? forecastNow(d).left
          : pointed(open);
      // A queue in points that holds nothing but external dependencies has no work to forecast.
      const queued = new Set(d.teams?.map((t) => t.team));
      const idle = d.teams
        ? open.filter((it) => isExternal(it) && !queued.has(own.teams?.owner(it.id) ?? '')).length
        : 0;
      if (open.some(isExternal)) seen.external++;
      expect([seed, name, counted + idle + d.leftOut]).toEqual([seed, name, open.length]);
      const said = forecastNow(d).left > 0 ? d.notes.join(' ') : '';
      if (d.leftOut > 0 && said) expect(said).toContain(`${d.leftOut} item`);
      seen.forecasts++;
      if (d.leftOut > 0) seen.named++;
      if (d.notes.some((n) => n.includes('average'))) seen.assumed++;
      expect([seed, name, round(forecastNow(d).left)]).toEqual([seed, name, total(open, worth, d.unit === 'count')]);
      return d;
    };
    const whole = check('whole', () => true);
    check('filter', (id) => id % 3 !== 0);
    check('epic', () => true, epic);

    for (const cardLevel of [0, 1, 2]) {
      const model = buildMap(s, profile, { groupLevel: 0, cardLevel });
      const { teams, units } = base;
      const groups = countedGroups({ model, profile, units, visible: () => true }, s.items);
      const work = model.groups.flatMap((g) => g.cells.flat()).flatMap((c) => cardWorkFinder(model, s.items)(c).work);
      const all = groups?.flat() ?? work;
      for (const items of [all, ...(groups ?? [])]) {
        const f = teams ? teamsForecast(items, teams, asOf, units) : forecast(items, model.columns, asOf, units);
        const open = items.filter(isOpen);
        if (!f) {
          expect([seed, open.filter((it) => !isExternal(it))]).toEqual([seed, []]);
          continue;
        }
        if ('none' in f) {
          // Only when nobody finished anything here, or nothing with points, and every open item is named.
          const ended = (teams?.teams.map((t) => t.iterations) ?? [s.iterations])
            .flat()
            .filter((i) => isFinished(i, asOf));
          const inSprint = (it: WorkItem): boolean => {
            const at = Date.parse(it.closed ?? '');
            return ended.some((i) => at >= (columnStart(i) ?? Infinity) && at < (columnEnd(i) ?? 0));
          };
          const done = items.filter((it) => it.state_category === 'completed' && inSprint(it));
          expect([seed, done.filter((it) => (it.points ?? 0) > 0 || units?.unit === 'count')]).toEqual([seed, []]);
          if (teams) expect([seed, sumOf(f.none, /(\d+) items?/g)]).toEqual([seed, open.length]);
          seen.none++;
          continue;
        }
        if ('moved' in f && f.lender !== f.fallback) seen.otherLender++;
        const worth = worthIn(base, 'moved' in f ? f.moved : [], 'moved' in f ? f.lender : undefined);
        const pointed = (list: readonly WorkItem[]): number =>
          list.filter((it) => worth(it) > 0 || isExternal(it)).length;
        const queueOf = (id: number): string => {
          const team = teams?.owner.get(id) ?? teams?.fallback ?? '';
          const moved = 'moved' in f && f.moved.some((m) => m.team === team);
          return moved ? f.lender : team;
        };
        const counted =
          'parts' in f
            ? f.parts.reduce(
                (n, p) =>
                  n + (p.unit === 'items' ? p.remaining : pointed(open.filter((it) => queueOf(it.id) === p.team))),
                0,
              )
            : f.unit === 'items'
              ? f.remaining
              : pointed(open);
        const queued = new Set('parts' in f ? f.parts.map((p) => p.team) : ['']);
        const idle = open.filter((it) => isExternal(it) && !queued.has(queueOf(it.id))).length;
        expect([seed, `rollup ${cardLevel}`, counted + idle + f.leftOut]).toEqual([
          seed,
          `rollup ${cardLevel}`,
          open.length,
        ]);
        expect([seed, `rollup ${cardLevel}`, round(f.remaining)]).toEqual([
          seed,
          `rollup ${cardLevel}`,
          total(open, worth, f.unit === 'items'),
        ]);
        const names = (list: readonly { team: string }[] = []): string[] => list.map((m) => m.team).sort();
        const sameQueues =
          (!('moved' in f) || f.lender === f.fallback) &&
          names('moved' in f ? f.moved : []).join() === names(plan.teams?.moved).join();
        if (items === all && whole && forecastNow(whole).left > 0 && units?.level === 1 && sameQueues) {
          expect([seed, f.leftOut]).toEqual([seed, whole.leftOut]);
          const sameUnit = (f.unit === 'items') === (whole.unit === 'count');
          if (sameUnit) expect([seed, round(f.remaining)]).toEqual([seed, round(forecastNow(whole).left)]);
          if (whole.unit === 'count' && whole.leftOut > 0) seen.inTotal++;
          seen.compared++;
        }
        seen.estimates++;
        if (f.leftOut > 0) seen.named++;
      }
    }
  }
  expect(seen.forecasts).toBeGreaterThan(150);
  expect(seen.estimates).toBeGreaterThan(80);
  expect(seen.named).toBeGreaterThan(25);
  expect(seen.compared).toBeGreaterThan(40);
  expect(seen.inTotal).toBeGreaterThan(2);
  expect(seen.none).toBeGreaterThan(5);
  expect(seen.otherLender).toBeGreaterThan(5);
  expect(seen.external).toBeGreaterThan(50);
  expect(seen.assumed).toBeGreaterThan(10);
}, 30_000);

it('counts every item done in a sprint for exactly one team', () => {
  let shared = 0;
  for (let seed = 1; seed <= 120; seed++) {
    const { s, asOf } = randomProject(seed);
    const input = { ...countedInput(inputOf(s, asOf), s.items), units: undefined, usePoints: false };
    const { teams } = input;
    if (!teams) continue;
    const paths = new Set(teams.teams.flatMap((t) => t.iterations.map((i) => i.path)));
    const types = profile.levels[input.model.cardLevel]?.types ?? [];
    const finished = s.items.filter((it) => it.state_category === 'completed' && types.includes(it.item_type));
    const inSprint = finished.filter((it) => paths.has(it.iteration)).length;
    const each = (teamVelocities(input, 99) ?? []).flatMap((t) => t.data.entries.map((e) => e.value));
    expect([seed, each.reduce((a, b) => a + b, 0)]).toEqual([seed, inSprint]);
    const all = allTeamsVelocity(input, 99)?.entries.map((e) => e.value) ?? [];
    expect([seed, all.reduce((a, b) => a + b, 0)]).toEqual([seed, inSprint]);
    const areas = s.forecast_teams.flatMap((t) => t.members ?? []);
    shared += areas.length - new Set(areas).size;
  }
  expect(shared).toBeGreaterThan(50);
});
