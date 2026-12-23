import { describe, expect, it } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import { workItem } from '../../testing/workItem';
import { buildMap, type MapModel } from '../mapModel';
import { burndownSeries } from './burndown';
import { flowOf } from './cumulativeFlow';
import { countsIn } from './input';
import { countedInput, otherLevel } from './points';
import { paceUnits } from './teamUnit';

const profile = {
  levels: [
    { name: 'Epics', types: ['Epic'] },
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
    { name: 'Tasks', types: ['Task'] },
  ],
  hidden_types: [],
  hidden_states: [],
  blocked_states: [],
  fields: { points: 'Points' },
} as unknown as Profile;

const model = (cardLevel: number, groupLevel = 0): MapModel =>
  ({ groupLevel, cardLevel, columns: [], groups: [] }) as unknown as MapModel;

const hist = (id: number, item_type: string, points: number | null): HistoryItem => ({
  id,
  title: `Item ${id}`,
  item_type,
  state: 'New',
  state_category: 'proposed',
  points,
  iteration: 'P\\S',
  parent: null,
  blocked_flag: false,
});

describe('countsIn', () => {
  const snap = {
    instant: '2026-01-05T00:00:00Z',
    past: true,
    items: [hist(1, 'Feature', null), hist(2, 'Story', 5), hist(3, 'Story', 3), hist(4, 'Task', 2)],
    predecessors: [],
    dependencies: [],
  };

  it('counts the card level only, as the filters show it', () => {
    const stories = countsIn({ model: model(2), profile, visible: (id) => id !== 3 });
    expect(snap.items.filter(stories).map((it) => it.id)).toEqual([2]);
    expect(flowOf(snap, countsIn({ model: model(2), profile, visible: () => true })).proposed).toBe(8);
    expect(flowOf(snap, countsIn({ model: model(1), profile, visible: () => true })).proposed).toBe(0);
  });

  it('keeps the burndown to the card level', () => {
    const at = new Date(Date.parse(snap.instant));
    const plan = { bounds: [at, new Date(at.getTime() + 86_400_000)], nowMs: at.getTime(), nowInstant: snap.instant };
    const days = { working: [true], only: false };
    const left = (card: number) =>
      burndownSeries(plan, [snap], profile, countsIn({ model: model(card), profile, visible: () => true }), days)[0]
        ?.remaining?.ready;
    expect([left(1), left(2), left(3)]).toEqual([0, 8, 2]);
  });

  it('counts a flagged item as blocked when the profile names a flag field, as Held up does', () => {
    const at = new Date(Date.parse(snap.instant));
    const plan = { bounds: [at, new Date(at.getTime() + 86_400_000)], nowMs: at.getTime(), nowInstant: snap.instant };
    const days = { working: [true], only: false };
    const flagged = { ...snap, items: [hist(2, 'Story', 5), { ...hist(3, 'Story', 3), blocked_flag: true }] };
    const remaining = (p: Profile) =>
      burndownSeries(plan, [flagged], p, countsIn({ model: model(2), profile: p, visible: () => true }), days)[0]
        ?.remaining;
    const withFlag = { ...profile, fields: { points: 'Points', blocked_flag: 'Stuck' } } as unknown as Profile;
    expect(remaining(withFlag)).toMatchObject({ ready: 5, blocked: 3 });
    expect(remaining(profile)).toMatchObject({ ready: 8, blocked: 0 });
  });
});

describe('the counted level', () => {
  const items = [
    workItem(1, { item_type: 'Epic', points: 90 }),
    workItem(2, { item_type: 'Feature', parent: 1, points: 40 }),
    workItem(3, { item_type: 'Story', parent: 2, points: 3 }),
    workItem(4, { item_type: 'Story', parent: 2, points: 5 }),
    workItem(5, { item_type: 'Story', parent: 1 }),
    workItem(6, { item_type: 'Task', parent: 3, points: 1 }),
  ];
  const at = (cardLevel: number, visible: (id: number) => boolean = () => true, list = items) => {
    const snapshot = { items: list, dependencies: [], iterations: [] } as unknown as Snapshot;
    const units = paceUnits(snapshot, profile, '2026-01-05T00:00:00Z');
    const shown = { model: buildMap(snapshot, profile, { groupLevel: 0, cardLevel }), profile, units, visible };
    const counted = countedInput(shown, list);
    const ids = counted.model.groups.map((g) => [
      g.item?.id ?? null,
      ...g.cells
        .flat()
        .filter((it) => counted.visible(it.id))
        .map((it) => it.id),
    ]);
    return { ids, other: otherLevel(shown) };
  };

  it('is the one where most items have points, for every choice of cards, and is named when it is another one', () => {
    for (const cards of [1, 2, 3]) expect(at(cards).ids).toEqual([[1, 3, 4, 5]]);
    expect([1, 2, 3].map((cards) => at(cards).other)).toEqual(['Stories', null, 'Stories']);
  });

  it('is the cards when nothing has points', () => {
    const bare = items.map((it) => ({ ...it, points: null }));
    expect(at(1, undefined, bare)).toEqual({ ids: [[1, 2]], other: null });
  });

  it('follows the filter on the cards, above or below it', () => {
    expect(at(1, (id) => id !== 2).ids).toEqual([[1, 5]]);
    expect(at(3, (id) => id !== 6 && id !== 4).ids).toEqual([[1, 5]]);
  });
});
