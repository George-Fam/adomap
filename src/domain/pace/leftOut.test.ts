import { expect, it, vi } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { historyOf, inputOf, profile, randomProject } from '../../testing/paceProject';
import { cardWorkFinder, forecast, levelUnits, teamsForecast } from '../../views/rollup/model';
import { buildMap } from '../mapModel';
import { forecastFrom, forecastItem, forecastNow, forecastPlan, subtree, type Forecast } from './forecast';
import { pointedInput } from './points';

vi.stubEnv('TZ', 'UTC');

const isOpen = (it: WorkItem): boolean => it.state_category !== 'completed' && it.state_category !== 'removed';
const total = (items: readonly WorkItem[], count: boolean): number =>
  count ? items.length : items.reduce((n, it) => n + (it.points ?? 0), 0);
const pointed = (items: readonly WorkItem[]): number => items.filter((it) => (it.points ?? 0) > 0).length;

it('names every open item a forecast leaves out, no more and no less', () => {
  const seen = { forecasts: 0, estimates: 0, named: 0, compared: 0, inTotal: 0 };
  for (let seed = 1; seed <= 80; seed++) {
    const { s, asOf, epic } = randomProject(seed);
    const base = pointedInput(inputOf(s, asOf), s.items);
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
      const inQueue = (team: string): WorkItem[] => open.filter((it) => own.teams?.owner(it.id) === team);
      const counted = d.teams
        ? d.teams.reduce((n, t) => n + (t.unit === 'count' ? t.left : pointed(inQueue(t.team))), 0)
        : d.unit === 'count'
          ? forecastNow(d).left
          : pointed(open);
      expect([seed, name, counted + d.leftOut]).toEqual([seed, name, open.length]);
      const said = forecastNow(d).left > 0 ? d.notes.join(' ') : '';
      if (d.leftOut > 0 && said) expect(said).toContain(`${d.leftOut} item`);
      seen.forecasts++;
      if (d.leftOut > 0) seen.named++;
      expect([seed, name, forecastNow(d).left]).toEqual([seed, name, total(open, d.unit === 'count')]);
      return d;
    };
    const whole = check('whole', () => true);
    check('filter', (id) => id % 3 !== 0);
    check('epic', () => true, epic);

    for (const cardLevel of [0, 1]) {
      const model = buildMap(s, profile, { groupLevel: 0, cardLevel });
      const parts = model.groups.flatMap((g) => g.cells.flat()).map(cardWorkFinder(model, s.items));
      const work = parts.flatMap((p) => p.work);
      const below = parts.flatMap((p) => p.subtree);
      const { teams } = base;
      const units = base.units && levelUnits(base.units, profile, model, s.items);
      const f = teams
        ? teamsForecast(work, teams, asOf, units, below)
        : forecast(work, model.columns, asOf, units, below);
      if (!f) continue;
      const open = (units?.types ? below.filter((it) => types.includes(it.item_type)) : work).filter(isOpen);
      const queueOf = (id: number): string => {
        const team = teams?.owner.get(id) ?? teams?.fallback ?? '';
        const moved = 'moved' in f && f.moved.some((m) => m.team === team);
        return moved ? f.fallback : team;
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
      expect([seed, `rollup ${cardLevel}`, counted + f.leftOut]).toEqual([seed, `rollup ${cardLevel}`, open.length]);
      expect([seed, `rollup ${cardLevel}`, f.remaining]).toEqual([
        seed,
        `rollup ${cardLevel}`,
        total(open, f.unit === 'items'),
      ]);
      const names = (list: readonly { team: string }[] = []): string[] => list.map((m) => m.team).sort();
      const sameQueues = names('moved' in f ? f.moved : []).join() === names(plan.teams?.moved).join();
      if (whole && forecastNow(whole).left > 0 && cardLevel === 1 && units?.types && sameQueues) {
        expect([seed, f.leftOut]).toEqual([seed, whole.leftOut]);
        const sameUnit = (f.unit === 'items') === (whole.unit === 'count');
        if (sameUnit) expect([seed, f.remaining]).toEqual([seed, forecastNow(whole).left]);
        if (whole.unit === 'count' && whole.leftOut > 0) seen.inTotal++;
        seen.compared++;
      }
      seen.estimates++;
      if (f.leftOut > 0) seen.named++;
    }
  }
  expect(seen.forecasts).toBeGreaterThan(150);
  expect(seen.estimates).toBeGreaterThan(80);
  expect(seen.named).toBeGreaterThan(25);
  expect(seen.compared).toBeGreaterThan(40);
  expect(seen.inTotal).toBeGreaterThan(2);
});
