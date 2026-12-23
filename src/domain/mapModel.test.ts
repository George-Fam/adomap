import { describe, expect, it } from 'vitest';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import { workItem } from '../testing/workItem';
import { links, isReady, waitsOn, heldText } from './workspace';
import { buildMap, highestLevelWithCards, visibleLevels, withoutIdleColumns } from './mapModel';

const item = (id: number, item_type: string, parent: number | null, iteration = '', state = 'New'): WorkItem =>
  workItem(id, { title: `Item ${id}`, item_type, state, parent, iteration });

const done = (it: WorkItem): WorkItem => ({ ...it, state_category: 'completed' });

const profile = {
  levels: [
    { name: 'Initiatives', types: ['Initiative'] },
    { name: 'Epics', types: ['Epic'] },
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  hidden_types: ['Initiative'],
  hidden_states: ['Removed'],
} as unknown as Profile;

const snap = (items: WorkItem[], dependencies: Snapshot['dependencies'] = []): Snapshot => ({
  items,
  warnings: [],
  dependencies,
  iterations: [
    { path: 'P\\S1', name: 'S1', start: null, finish: null },
    { path: 'P\\S2', name: 'S2', start: null, finish: null },
  ],
  calendar: null,
  teams: [],
  outside_dependencies: [],
  default_team: null,
  forecast_teams: [],
});

const items = [
  item(1, 'Initiative', null),
  item(2, 'Epic', 1),
  item(3, 'Feature', 2, 'P\\S1'),
  item(4, 'Feature', 2, 'P\\S2'),
  item(5, 'Feature', 2, 'P\\Other'),
  item(6, 'Feature', null, 'P\\S1'),
  item(7, 'Feature', 2, 'P\\S1', 'Removed'),
  item(8, 'Story', 3, 'P\\S1'),
  item(9, 'Story', 4, 'P\\S2'),
  item(10, 'Feature', 99),
  item(11, 'Feature', 12, 'P\\S2'),
  item(12, 'Epic', 1),
];

describe('buildMap', () => {
  it('defaults to the first two visible levels', () => {
    expect(visibleLevels(profile)).toEqual([1, 2, 3]);
    const m = buildMap(snap(items), profile);
    expect([m.groupLevel, m.cardLevel]).toEqual([1, 2]);
  });

  it('buckets cards into iteration columns, unplanned and ungrouped', () => {
    const m = buildMap(snap(items), profile);
    expect(m.columns.map((c) => c.name)).toEqual(['S1', 'S2', 'Unplanned']);
    const ids = (g: number) => m.groups[g]?.cells.map((c) => c.map((i) => i.id));
    expect(m.groups.map((g) => g.item?.id ?? null)).toEqual([2, 12, null]);
    expect(ids(0)).toEqual([[3], [4], [5]]);
    expect(ids(1)).toEqual([[], [11], []]);
    expect(ids(2)).toEqual([[6], [], [10]]);
    expect(m.waves).toBeNull();
  });

  it('puts groups and cards in backlog order, and those without a rank last by ID', () => {
    const ranks = new Map([
      [2, 20],
      [12, 10],
      [3, 9],
      [6, 5],
      [10, 1],
      [11, 7],
    ]);
    const extra = [
      item(13, 'Feature', 12, 'P\\S2'),
      item(14, 'Feature', 12, 'P\\S2'),
      item(15, 'Feature', 12, 'P\\S2'),
    ];
    ranks.set(15, 3);
    const m = buildMap(snap([...items, ...extra].map((it) => ({ ...it, rank: ranks.get(it.id) ?? null }))), profile);
    expect(m.groups.map((g) => g.item?.id ?? null)).toEqual([12, 2, null]);
    expect(m.groups[0]?.cells[1]?.map((c) => c.id)).toEqual([15, 11, 13, 14]);
  });

  it('removes hidden states and types', () => {
    const all = buildMap(snap(items), profile).groups.flatMap((g) => g.cells.flat().map((i) => i.id));
    expect(all).not.toContain(7);
    expect(all).not.toContain(1);
  });

  it('tolerates skipped levels', () => {
    const m = buildMap(snap([item(2, 'Epic', null), item(8, 'Story', 2, 'P\\S1')]), profile, {
      groupLevel: 1,
      cardLevel: 3,
    });
    expect(m.groups[0]?.item?.id).toBe(2);
    expect(m.groups[0]?.cells[0]?.map((i) => i.id)).toEqual([8]);
  });

  it('layers cards into waves, rolling up descendants', () => {
    const m = buildMap(
      snap(items, [
        { predecessor: 8, successor: 4 },
        { predecessor: 4, successor: 5 },
        { predecessor: 8, successor: 3 },
      ]),
      profile,
    );
    expect(m.waves?.get(3)).toBe(0);
    expect(m.waves?.get(4)).toBe(1);
    expect(m.waves?.get(5)).toBe(2);
    expect(m.cycles).toEqual([]);
  });

  it('reports cycles instead of throwing', () => {
    const m = buildMap(
      snap(items, [
        { predecessor: 3, successor: 4 },
        { predecessor: 9, successor: 3 },
        { predecessor: 4, successor: 5 },
      ]),
      profile,
    );
    expect(m.cycles).toEqual([[3, 4]]);
    expect(m.waves?.has(3)).toBe(false);
    expect(m.waves?.has(5)).toBe(false);
    expect(m.waves?.get(6)).toBe(0);
  });

  it('reads 20,000 cards that wait on a cycle one after another', () => {
    const list = Array.from({ length: 20000 }, (_, i) => item(i + 100, 'Story', null));
    const m = buildMap(
      snap(list, [
        { predecessor: 101, successor: 100 },
        ...list.slice(1).map((it) => ({ predecessor: it.id - 1, successor: it.id })),
      ]),
      profile,
      { groupLevel: 2, cardLevel: 3 },
    );
    expect(m.cycles).toEqual([[100, 101]]);
    expect(m.waves?.size).toBe(0);
    expect(m.openLinks.length).toBe(20000);
  });

  it('lets a completed or removed predecessor hold nothing back', () => {
    const list = [
      done(item(20, 'Feature', 2)),
      { ...item(21, 'Feature', 2), state_category: 'removed' as const },
      item(22, 'Feature', 2),
      item(23, 'Feature', 2),
      item(24, 'Feature', 2),
      done(item(25, 'Feature', 2)),
    ];
    const deps = [
      { predecessor: 20, successor: 21 },
      { predecessor: 21, successor: 22 },
      { predecessor: 22, successor: 23 },
      { predecessor: 20, successor: 24 },
      { predecessor: 23, successor: 25 },
    ];
    const m = buildMap(snap(list, deps), profile);
    expect(Object.fromEntries(m.waves ?? [])).toEqual({ 20: 0, 21: 0, 22: 0, 23: 1, 24: 0, 25: 0 });
    expect(m.edges).toHaveLength(deps.length);
  });

  it('does not count a loop through a done card as a cycle', () => {
    const list = [done(item(20, 'Feature', 2)), item(21, 'Feature', 2), item(22, 'Feature', 2)];
    const m = buildMap(
      snap(list, [
        { predecessor: 20, successor: 21 },
        { predecessor: 21, successor: 22 },
        { predecessor: 22, successor: 20 },
      ]),
      profile,
    );
    expect(m.cycles).toEqual([]);
    expect(Object.fromEntries(m.waves ?? [])).toEqual({ 20: 0, 21: 0, 22: 1 });
    expect(m.edges).toHaveLength(3);
  });
});

describe('open links', () => {
  // Features 20 and 21 are the cards; stories 201, 202 sit in 20 and 211, 212 in 21.
  const list = (...doneIds: number[]): WorkItem[] =>
    [
      item(20, 'Feature', 2),
      item(21, 'Feature', 2),
      item(201, 'Story', 20),
      item(202, 'Story', 20),
      item(211, 'Story', 21),
      item(212, 'Story', 21),
    ].map((it) => (doneIds.includes(it.id) ? done(it) : it));
  const read = (all: WorkItem[], ...pairs: Array<[number, number]>) => {
    const deps = pairs.map(([predecessor, successor]) => ({ predecessor, successor }));
    const m = buildMap(snap(all, deps), profile);
    return {
      edges: m.edges.length,
      open: m.openLinks.map((l) => l.items),
      wave: m.waves?.get(21),
      ready: isReady(21, links(m)),
      why: heldText(waitsOn(m).get(21) ?? []),
      cycles: m.cycles,
    };
  };
  const free = { edges: 1, open: [], wave: 0, ready: true, why: null, cycles: [] };

  it('stops blocking when the linked item is done, whatever its card', () => {
    expect(read(list(201), [201, 21])).toEqual(free);
  });

  it('keeps blocking while the linked item is open inside a finished card, and says which', () => {
    expect(read(list(20), [201, 21])).toEqual({
      ...free,
      open: [[[201, 21]]],
      wave: 1,
      ready: false,
      why: '#201, still open in finished #20',
    });
  });

  it('waits for the linked card itself, even when everything inside is done', () => {
    expect(read(list(201, 202), [20, 21])).toMatchObject({ wave: 1, ready: false, why: null });
  });

  it('no longer counts a link whose successor item is done', () => {
    expect(read(list(211), [20, 211])).toEqual(free);
    expect(read(list(211, 212), [20, 21])).toMatchObject({ wave: 1, ready: false });
  });

  it('blocks while one of several links between two cards is open', () => {
    const r = read(list(201), [201, 21], [202, 21]);
    expect(r).toMatchObject({ edges: 1, open: [[[202, 21]]], wave: 1, ready: false });
    expect(read(list(201, 202), [201, 21], [202, 21])).toEqual(free);
  });

  it('reports a cycle only through open links', () => {
    expect(read(list(201), [201, 21], [212, 202])).toMatchObject({ edges: 2, cycles: [], wave: 0, ready: true });
    expect(read(list(), [201, 21], [212, 202]).cycles).toEqual([[20, 21]]);
  });
});

describe('withoutIdleColumns', () => {
  it('leaves out iterations with neither dates nor cards, whatever their names', () => {
    const s = snap(items);
    s.iterations = [
      { path: 'P\\S1', name: 'S1', start: null, finish: null },
      { path: 'P\\Idle', name: 'Idle', start: null, finish: null },
      { path: 'P\\Dated', name: 'Dated', start: '2026-01-05T00:00:00Z', finish: null },
      { path: 'P\\S2', name: 'S2', start: null, finish: null },
    ];
    const m = withoutIdleColumns(buildMap(s, profile));
    expect(m.columns.map((c) => c.name)).toEqual(['S1', 'Dated', 'S2', 'Unplanned']);
    expect(m.groups[1]?.cells.map((c) => c.map((i) => i.id))).toEqual([[], [], [11], []]);
    const full = buildMap(snap(items), profile);
    expect(withoutIdleColumns(full)).toBe(full);
  });
});

describe('highestLevelWithCards', () => {
  const pick = (list: WorkItem[], group: number) => highestLevelWithCards(snap(list), profile, group);

  it('takes the highest level below the rows that has a card in an iteration column', () => {
    expect(pick(items, 1)).toBe(2);
    expect(pick(items, 0)).toBe(2);
    const noFeatures = [item(2, 'Epic', null), item(8, 'Feature', 2, 'P\\S1', 'Removed'), item(9, 'Story', 2, 'P\\S2')];
    expect(pick(noFeatures, 1)).toBe(3);
  });

  it('falls back to unplanned cards, then to none', () => {
    expect(pick([item(2, 'Epic', null), item(3, 'Feature', 2, 'P\\Other')], 0)).toBe(1);
    expect(pick([item(2, 'Epic', null)], 1)).toBe(1);
    expect(pick([item(1, 'Initiative', null)], 0)).toBeNull();
  });
});
