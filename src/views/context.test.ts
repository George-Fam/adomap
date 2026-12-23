import { describe, expect, it } from 'vitest';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import { tableRows } from '../domain/tableModel';
import { primaryOnly } from '../domain/teams';
import { heldText, waitsOn } from '../domain/workspace';
import { workItem } from '../testing/workItem';
import { runRules } from './attention/model';
import { viewContext } from './context';
import { overviewSignals } from './overview/model';

const profile = (over: Partial<Profile> = {}): Profile =>
  ({
    levels: [
      { name: 'Features', types: ['Feature'] },
      { name: 'Stories', types: ['Story'] },
    ],
    types: [],
    hidden_types: [],
    hidden_states: [],
    blocked_states: ['Blocked'],
    dependency_types: [],
    fields: { points: 'Points' },
    ...over,
  }) as unknown as Profile;

const task = (id: number, parent: number, over: Partial<WorkItem> = {}): WorkItem =>
  workItem(id, { item_type: 'Task', parent, points: 100, state: 'Blocked', target: '2020-01-01', ...over });

const cards = [workItem(1, { item_type: 'Feature' }), workItem(2, { parent: 1 }), workItem(3, { parent: 1 })];

const snap = (items: WorkItem[], pairs: Array<[number, number]>): Snapshot => ({
  items,
  dependencies: pairs.map(([predecessor, successor]) => ({ predecessor, successor })),
  iterations: [],
  warnings: [],
  calendar: null,
  teams: [],
  outside_dependencies: [],
  default_team: null,
  forecast_teams: [],
});

const read = (items: WorkItem[], pairs: Array<[number, number]>, p = profile()) =>
  viewContext(snap(items, pairs), p, 1_767_225_600, { groupLevel: 0, cardLevel: 1 }, true);
const why = (ctx: ReturnType<typeof read>, id: number) => heldText(waitsOn(ctx.model).get(id) ?? []);

const hiddenLevel = profile({
  levels: [...profile().levels, { name: 'Tasks', types: ['Task'] }],
  hidden_types: ['Task'],
});

describe.each([
  ['outside the levels', profile()],
  ['on a hidden level', hiddenLevel],
])('items %s', (_, p) => {
  it('hold a story back while they are open, and only then', () => {
    expect([...read([...cards, task(21, 2)], [[21, 3]], p).ready]).toEqual([2]);
    const closed = task(21, 2, { state_category: 'completed' });
    expect([...read([...cards, closed], [[21, 3]], p).ready]).toEqual([2, 3]);
    expect([...read([...cards, task(21, 2), task(31, 3)], [[21, 31]], p).ready]).toEqual([2]);
  });

  it('are named when their own story is finished', () => {
    const finished = cards.map((c) => (c.id === 2 ? { ...c, state_category: 'completed' as const } : c));
    expect(why(read([...finished, task(21, 2)], [[21, 3]], p), 3)).toBe('#21, still open in finished #2');
  });

  it('hold nothing back when their parent is not loaded', () => {
    const ctx = read([...cards, task(91, 90)], [[91, 3]], p);
    expect([...ctx.ready]).toEqual([2, 3]);
  });

  it('change no row, count, point, date or rule', () => {
    const numbers = (items: WorkItem[], pairs: Array<[number, number]>) => {
      const ctx = read(items, pairs, p);
      return {
        ids: [...ctx.byId.keys()],
        asOf: ctx.asOf,
        cells: ctx.model.groups,
        rows: tableRows(ctx.model).map((r) => r.item),
        signals: overviewSignals(ctx),
        rules: runRules({
          items: [...ctx.byId.values()],
          loaded: [...ctx.byId.values()],
          cards: [],
          columns: ctx.model.columns,
          sprintsOf: () => ctx.model.columns,
          sprints: ctx.sprints,
          profile: p,
          asOf: ctx.asOf,
          ready: new Set(),
          staleDays: 14,
        }),
      };
    };
    const late = task(21, 2, { changed: '2030-01-01T00:00:00Z', state_category: 'in_progress' });
    expect(numbers([...cards, late, task(31, 3)], [[21, 31]])).toEqual(numbers(cards, []));
  });

  it('follow their story when the snapshot is narrowed to one team', () => {
    const own = (it: WorkItem, team: string): WorkItem => ({ ...it, teams: [team] });
    const items = [own(workItem(2, {}), 'A'), own(workItem(3, {}), 'B'), task(21, 2), task(22, 21), task(31, 3)];
    const lanes = ['A', 'B'].map((team) => ({ project: 'P', team, iterations: [] }));
    const main = primaryOnly({ ...snap(items, []), teams: lanes }, p, false);
    expect(main.items.map((i) => i.id)).toEqual([2, 21, 22]);
  });
});
