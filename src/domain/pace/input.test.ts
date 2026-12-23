import { describe, expect, it } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { Profile } from '../../api/generated/Profile';
import { workItem } from '../../testing/workItem';
import type { MapModel } from '../mapModel';
import { burndownSeries } from './burndown';
import { flowOf } from './cumulativeFlow';
import { countsIn } from './input';
import { pointsLevel } from './points';

const profile = {
  levels: [
    { name: 'Epics', types: ['Epic'] },
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
    { name: 'Tasks', types: ['Task'] },
  ],
  hidden_types: [],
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

  it('counts a flagged item as blocked when the profile names a flag field, as Blockers does', () => {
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

describe('pointsLevel', () => {
  const items = [
    workItem(1, { item_type: 'Feature' }),
    workItem(2, { item_type: 'Story', points: 3 }),
    workItem(3, { item_type: 'Task' }),
  ];

  it('is here when the card level has points, or nothing does', () => {
    expect(pointsLevel(profile, model(2), items)).toEqual({ kind: 'here' });
    expect(pointsLevel(profile, model(1), [items[0] ?? workItem(9)])).toEqual({ kind: 'here' });
    const none = { ...profile, fields: { points: null } } as unknown as Profile;
    expect(pointsLevel(none, model(1), items)).toEqual({ kind: 'here' });
  });

  it('names the nearest level below with points, else above (not above the rows)', () => {
    expect(pointsLevel(profile, model(1), items)).toEqual({
      kind: 'elsewhere',
      level: 2,
      note: 'Features have no points; points are on Stories.',
      action: 'Show Stories',
    });
    expect(pointsLevel(profile, model(3, 1), items)).toMatchObject({ level: 2, action: 'Show Stories' });
    expect(pointsLevel(profile, model(3, 3), items)).toEqual({ kind: 'here' });
  });

  it('does not offer a level whose pointed items are all in hidden states', () => {
    const hiddenStates = { ...profile, hidden_states: ['Removed'] } as unknown as Profile;
    const removed = [
      workItem(2, { item_type: 'Story', points: 3, state: 'Removed' }),
      workItem(3, { item_type: 'Task' }),
    ];
    expect(pointsLevel(hiddenStates, model(1), removed)).toEqual({ kind: 'here' });
  });
});
