import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { buildMap, type MapColumn } from '../../domain/mapModel';
import { cardWorkFinder, countedGroups } from '../../domain/pace/progress';
import { unitWhy, type PaceUnits } from '../../domain/pace/teamUnit';
import {
  columnRanks,
  doneText,
  estimateWhy,
  exactPoints,
  forecast,
  groupRow,
  numberWidth,
  pointsText,
  rowAfterKey,
  summarize,
  teamsForecast,
  teamsForecastText,
  type TeamPart,
  type TeamsForecast,
} from './model';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const estimated = (f: ReturnType<typeof teamsForecast>): TeamsForecast => (f && !('none' in f) ? f : fail());
const fail = (): never => {
  throw new Error('no forecast');
};
const item = (id: number, o: Partial<WorkItem> = {}): WorkItem =>
  workItem(id, { state: 'Active', state_category: 'in_progress', points: 2, ...o });
const cols: MapColumn[] = [
  { path: 'P\\S1', name: 'S1', start: '2026-01-01', finish: '2026-01-14' },
  { path: 'P\\S2', name: 'S2', start: '2026-01-15', finish: '2026-01-28' },
  { path: 'P\\S3', name: 'S3', start: '2026-01-29', finish: '2026-02-11' },
  { path: null, name: 'Unplanned', start: null, finish: null },
];

describe('forecast', () => {
  it('divides remaining by the average closed per completed sprint', () => {
    const work = [
      item(1, { state_category: 'completed', closed: '2026-01-10T10:00:00Z' }),
      item(2, { state_category: 'completed', closed: '2026-01-20T10:00:00Z' }),
      item(3, { state_category: 'completed', closed: '2026-01-25T10:00:00Z' }),
      item(4),
      item(5),
      item(6),
      item(7),
    ];
    const f = forecast(work, cols, '2026-01-29T00:00:00Z');
    expect(f).toMatchObject({ unit: 'pts', perSprint: 3, remaining: 8, sprints: 3 });
  });
  const levels = [
    { name: 'Epics', types: ['Epic'] },
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
    { name: 'Tasks', types: ['Task'] },
  ];
  const profile = { levels, hidden_types: [], hidden_states: [], fields: { points: 'P' } } as unknown as Profile;
  // The estimate of the one epic, counted on stories, with any level as the cards.
  const estimate = (below: WorkItem[], cardLevel: number, unit: 'points' | 'count' = 'points') => {
    const all = [item(100, { item_type: 'Epic', points: null }), ...below];
    const snapshot = { items: all, dependencies: [], iterations: [] } as unknown as Snapshot;
    const model = buildMap(snapshot, profile, { groupLevel: 0, cardLevel });
    const units: PaceUnits = { teams: [], unit, mixed: false, level: 2, external: new Set() };
    const [epic] = countedGroups({ model, profile, units, visible: () => true }, all) ?? [];
    return forecast(epic ?? [], cols, '2026-01-29T00:00:00Z', units);
  };
  const closed = { state_category: 'completed', closed: '2026-01-10T10:00:00Z' } as const;
  const story = (id: number, o: Partial<WorkItem> = {}) => item(id, { item_type: 'Story', parent: 101, ...o });
  const feature = item(101, { item_type: 'Feature', parent: 100, points: 100 });
  it.each([1, 2, 3])('counts one level, each item once, whatever the cards are: cards at level %i', (cardLevel) => {
    const none = { points: null };
    const nested = [story(1, { ...closed, ...none }), story(2, none), story(3, { ...none, parent: 2 })];
    const tasks = [5, 6, 7].map((id) => item(id, { item_type: 'Task', parent: 2 }));
    const below = [feature, ...nested, ...tasks];
    expect(estimate(below, cardLevel, 'count')).toMatchObject({ unit: 'items', remaining: 2, perSprint: 0.5 });
    expect(estimate(below, cardLevel)).toMatchObject({ unit: 'items', remaining: 2 });
    for (const [own, remaining, leftOut] of [
      [5, 6, 0],
      [null, 1, 1],
    ]) {
      const some = [story(1, closed), story(2, { points: own }), story(3, { points: 1 }), ...tasks];
      expect(estimate([feature, ...some], cardLevel)).toMatchObject({ unit: 'pts', remaining, leftOut });
    }
  });
  it('estimates in items when none of the open work has points', () => {
    const work = [item(1, closed), item(2, closed), item(3, { points: null })];
    expect(forecast(work, cols, '2026-01-29T00:00:00Z')).toMatchObject({ unit: 'items', remaining: 1, sprints: 1 });
  });
  it('says why there is no estimate, and is null when nothing is open', () => {
    const why = (asOf: string, ...work: WorkItem[]) => forecast(work, cols, asOf);
    expect(why('2026-01-05T00:00:00Z', item(1))).toEqual({
      none: 'No estimate: there is no finished sprint. Open: 2 pts.',
    });
    expect(why('2026-03-01T00:00:00Z', item(1))).toMatchObject({
      none: expect.stringMatching(/nothing was finished here/),
    });
    expect(why('2026-03-01T00:00:00Z')).toBeNull();
  });
});

describe('summarize span', () => {
  it('spans open work columns and flags unplanned', () => {
    const profile = { blocked_states: ['Blocked'], dependency_types: [] } as never;
    const col = (p: string): number => cols.findIndex((c) => c.path === p) as number;
    const work = [
      item(1, { iteration: 'P\\S2' }),
      item(2, { iteration: 'P\\S3', state: 'Blocked' }),
      item(3, { iteration: 'P\\S1', state_category: 'completed' }),
      item(4, { iteration: '' }),
    ];
    const s = summarize(
      work,
      work,
      profile,
      () => false,
      (i) => (i ? col(i) : 3),
      [0, 1, 2, 3],
      null,
      [],
    );
    expect(s).toMatchObject({ first: 1, last: 2, unplanned: true, blocked: 1 });
  });
});

describe('group work with a card under a card', () => {
  it('counts every card once and keeps the parent', () => {
    const [a, b, task] = [item(1), item(2, { parent: 1, points: 3 }), item(3, { parent: 1, points: 1 })] as const;
    const model = { groups: [{ item: null, cells: [[a, b]] }] };
    const parts = (items: WorkItem[]) => {
      const own = [a, b].map(cardWorkFinder(model, items));
      return [own.flatMap((w) => w.work), own.flatMap((w) => w.subtree)].map((l) => l.map((it) => it.id));
    };
    expect(parts([a, b])).toEqual([
      [1, 2],
      [1, 2],
    ]);
    expect(parts([a, b, task])).toEqual([
      [3, 2],
      [1, 3, 2],
    ]);
  });
});

describe('summarize sprint range', () => {
  it('goes by date when the iteration tree does not', () => {
    const [s1, s2, s3, unplanned] = cols as [MapColumn, MapColumn, MapColumn, MapColumn];
    const later: MapColumn = { path: 'P\\Later', name: 'Later', start: null, finish: null };
    const tree = [s3, later, s1, s2, unplanned];
    const work = ['P\\S3', 'P\\S1', 'P\\S2'].map((iteration, i) => item(i + 1, { iteration }));
    const profile = { blocked_states: [], dependency_types: [] } as never;
    const at = (path: string): number => tree.findIndex((c) => c.path === path);
    const s = summarize(work, work, profile, () => false, at, columnRanks(tree), null, []);
    expect([s.first, s.last].map((i) => tree[i ?? 0]?.name)).toEqual(['S1', 'S3']);
  });
});

describe('numberWidth', () => {
  it('makes room for the longest numbers and keeps the usual width for short ones', () => {
    const tally = (points: number, donePoints: number) => ({
      count: 69,
      done: 40,
      inProgress: 0,
      blocked: 0,
      points,
      donePoints,
      inProgressPoints: 0,
      blockedPoints: 0,
    });
    const long = tally(633.5, 536.5);
    expect(`${doneText(long)} ${pointsText(long)}`).toBe('40/69 536.5/633.5');
    expect(numberWidth(['8/20', pointsText(long)])).toBeGreaterThan(5);
    expect(numberWidth(['8/20'])).toBe(4);
  });

  it('shortens a total from 10,000 points and keeps the exact one', () => {
    const tally = (points: number, donePoints: number) => ({
      count: 214,
      done: 16,
      inProgress: 0,
      blocked: 0,
      points,
      donePoints,
      inProgressPoints: 0,
      blockedPoints: 0,
    });
    const large = tally(100354.8, 96.8);
    expect(pointsText(large)).toBe('96.8/100.4K');
    expect(exactPoints(large)).toBe('96.8/100354.8 pts');
    expect(pointsText(tally(9999, 1760))).toBe('1760/9999');
    expect(exactPoints(tally(9999, 1760))).toBeNull();
  });
});

describe('rowAfterKey', () => {
  const row = (value: string, title: string, parent?: string) => ({ value, title, parent });
  const rows = [row('g1', 'Alpha'), row('c1', 'beta', 'g1'), row('c2', 'gamma', 'g1'), row('g2', 'Beacon')];
  const after = (at: number, type: string, key = type) => rows[rowAfterKey(rows, at, type, key)]?.value;
  it('goes where the tree keys go, over rows that are not drawn', () => {
    expect([after(0, 'ArrowDown'), after(3, 'ArrowDown'), after(0, 'ArrowUp')]).toEqual(['c1', undefined, undefined]);
    expect([after(1, 'End'), after(3, 'Home')]).toEqual(['g2', 'g1']);
    expect([after(2, 'ArrowLeft'), after(0, 'ArrowRight'), after(1, 'ArrowRight')]).toEqual(['g1', 'c1', undefined]);
    expect([after(1, 'TypeAhead', 'B'), after(3, 'TypeAhead', 'b')]).toEqual(['g2', 'c1']);
  });
  it('finds a group by the title on screen', () => {
    const groups = [
      groupRow(item(7, { title: 'Harbour' })),
      groupRow(item(8, { title: 'Lighthouse' })),
      groupRow(null),
    ];
    const list = groups.map((g) => ({ ...g, parent: undefined }));
    expect(['l', 'h', 'u'].map((key) => list[rowAfterKey(list, 0, 'TypeAhead', key)]?.value)).toEqual([
      'g8',
      'g7',
      'g-null',
    ]);
  });
});

describe('summarize own flags', () => {
  const profile = { blocked_states: ['Blocked'], dependency_types: ['Ext'] } as never;
  const flags = (self: WorkItem, subtree: WorkItem[]) => {
    const s = summarize(
      subtree,
      subtree,
      profile,
      () => false,
      () => 3,
      [0, 1, 2, 3],
      self,
      [],
    );
    return [s.blocked, s.ownBlocked, s.deps, s.ownDep, s.selfCounted];
  };
  it('tells a blocked group or open dependency apart from those below it, and keeps the numbers', () => {
    const group = item(1, { state: 'Blocked', item_type: 'Ext' });
    const below = [item(2, { state: 'Blocked' }), item(3, { item_type: 'Ext' }), item(4)];
    expect(flags(group, below)).toEqual([1, true, 1, true, false]);
    expect(flags(item(5), below)).toEqual([1, false, 1, false, false]);
    expect(flags(group, [group])).toEqual([1, true, 1, true, true]);
    expect(flags({ ...group, state_category: 'completed' }, below)).toEqual([1, false, 1, false, false]);
  });
});

describe('summarize late', () => {
  const profile = { blocked_states: [], dependency_types: [] } as never;
  const lateIds = new Set([1, 2]);
  const marks = (self: WorkItem, subtree: WorkItem[]) => {
    const s = summarize(
      subtree,
      subtree,
      profile,
      (it) => lateIds.has(it.id),
      () => 3,
      [0, 1, 2, 3],
      self,
      [],
    );
    return [s.late, s.ownLate, s.lateBelow];
  };
  it('marks a late group apart from the late items below it, and counts no item twice', () => {
    expect(marks(item(1), [item(2), item(3)])).toEqual([1, true, 1]);
    expect(marks(item(1), [item(3)])).toEqual([0, true, 0]);
    expect(marks(item(4), [item(2), item(3)])).toEqual([1, false, 1]);
    const alone = item(1);
    expect(marks(alone, [alone])).toEqual([1, true, 0]);
  });
});

describe('teamsForecast', () => {
  it('takes each team in its own unit, never adds points to items', () => {
    const iterations = cols
      .slice(0, 3)
      .map((c) => ({ path: c.path ?? '', name: c.name, start: c.start, finish: c.finish }));
    const third = { path: 'P\\S0', name: 'S0', start: '2025-12-18', finish: '2025-12-31' };
    const list = [third, ...iterations];
    const teams = {
      fallback: 'Alpha',
      teams: ['Alpha', 'Beta'].map((team) => ({ team, iterations: list })),
      owner: new Map([11, 12, 13].map((id) => [id, 'Beta'])),
    };
    const why = { kind: 'share', from: 'sprints', pointed: 0, finished: 12 } as const;
    const units: PaceUnits = {
      teams: [
        { team: 'Alpha', unit: 'points', auto: 'points', why, perItem: 4 },
        { team: 'Beta', unit: 'count', auto: 'count', why, perItem: null },
      ],
      unit: 'count',
      mixed: true,
      level: 1,
      external: new Set(),
    };
    const closed = { state_category: 'completed', closed: '2026-01-20T10:00:00Z' } as const;
    const story = (id: number, o: Partial<WorkItem> = {}) => item(id, { item_type: 'Story', ...o });
    const work = [
      story(1, { ...closed, points: 6 }),
      story(2, { points: 4 }),
      story(11, { ...closed, points: null }),
      story(12, { points: null }),
      story(13, { points: null }),
    ];
    const f = estimated(teamsForecast(work, teams, '2026-01-29T00:00:00Z', units));
    expect(f).toMatchObject({ unit: 'items', remaining: 3 });
    expect(f.parts.map((p) => [p.team, p.unit, p.remaining])).toEqual([
      ['Alpha', 'pts', 4],
      ['Beta', 'items', 2],
    ]);
  });

  it('counts a borrowed item without points as an average finished item, or all in items without such an average', () => {
    const at = (path: string, start: string, finish: string) => ({ path, name: path, start, finish });
    const list = [
      at('S0', '2025-12-18', '2025-12-31'),
      ...cols.slice(0, 2).map((c) => at(c.name, c.start ?? '', c.finish ?? '')),
    ];
    const teams = {
      fallback: 'Alpha',
      teams: [
        { team: 'Alpha', iterations: list },
        { team: 'Beta', iterations: list.slice(1) },
      ],
      owner: new Map([11, 12].map((id) => [id, 'Beta'])),
    };
    const closed = { state_category: 'completed', closed: '2026-01-20T10:00:00Z' } as const;
    const alpha = [1, 2, 3].map((id) => item(id, { ...closed, points: 4 }));
    const why = { kind: 'share', from: 'sprints', pointed: 3, finished: 3 } as const;
    const ask = (points: number | null, perItem: number | null) =>
      teamsForecast(
        [...alpha, item(4, { points: 3 }), item(11, { points }), item(12, { points })],
        teams,
        '2026-01-29T00:00:00Z',
        {
          teams: [{ team: 'Alpha', unit: 'points', auto: 'points', why, perItem }],
          unit: 'points',
          mixed: false,
          level: 1,
          external: new Set(),
        },
      );
    expect(ask(2, 4)).toMatchObject({ unit: 'pts', remaining: 7, moved: [{ team: 'Beta', remaining: 4, assumed: 0 }] });
    const average = estimated(ask(null, 4));
    expect(average).toMatchObject({ unit: 'pts', remaining: 11, moved: [{ team: 'Beta', remaining: 8, assumed: 2 }] });
    expect(teamsForecastText(average, '2026-01-29T00:00:00Z')).toMatch(/2 items without points count as 4 pts each/);
    const none = estimated(ask(null, null));
    expect(none).toMatchObject({ unit: 'items', remaining: 3, moved: [{ team: 'Beta', remaining: 2 }] });
    expect(none.parts).toMatchObject([{ team: 'Alpha', unit: 'items', remaining: 3, perSprint: 1, sprints: 3 }]);
  });

  it('uses the pace of the team that finished the most here when the default team finished nothing, and names it', () => {
    const at = (name: string, start: string, finish: string) => ({ path: name, name, start, finish });
    const list = [
      at('S0', '2025-12-18', '2025-12-31'),
      ...cols.slice(0, 2).map((c) => at(c.name, c.start!, c.finish!)),
    ];
    const teams = {
      fallback: 'Alpha',
      teams: ['Alpha', 'Beta', 'Gamma'].map((team) => ({ team, iterations: list })),
      owner: new Map([
        ...[11, 12, 13, 14].map((id) => [id, 'Beta'] as const),
        ...[21, 22].map((id) => [id, 'Gamma'] as const),
      ]),
    };
    const closed = { state_category: 'completed', closed: '2026-01-20T10:00:00Z' } as const;
    const asOf = '2026-01-29T00:00:00Z';
    const open = [item(1, { points: 1 }), item(11, { points: 4 }), item(21, { points: null })];
    const done = [item(12, closed), item(13, closed), item(22, { ...closed, points: null })];
    const why = { kind: 'chosen' } as const;
    const units: PaceUnits = {
      teams: ['Alpha', 'Beta', 'Gamma'].map((team) => ({ team, unit: 'points', auto: 'points', why, perItem: 2 })),
      unit: 'points',
      mixed: false,
      level: 1,
      external: new Set(),
    };
    const f = estimated(teamsForecast([...open, ...done], teams, asOf, units));
    expect(f).toMatchObject({ unit: 'pts', remaining: 7, lender: 'Beta', parts: [{ team: 'Beta', remaining: 7 }] });
    const tip = estimateWhy(units, f);
    expect(tip).toContain("Alpha has finished nothing here in its 3 finished sprints; its 1 pt uses Beta's pace");
    expect(tip).toContain("Gamma has finished no points here in its 3 finished sprints; its 2 pts use Beta's pace");
    expect(teamsForecast(open, teams, asOf, units)).toEqual({
      none: 'No estimate: nothing was finished here in a finished sprint. Open: Alpha 1 item, Beta 1 item, Gamma 1 item.',
    });
    expect(teamsForecast(done, teams, asOf, units)).toBeNull();
  });

  it('explains an estimate in items by the team that counts, else by the work without points', () => {
    const units: PaceUnits = {
      teams: [
        {
          team: 'Alpha',
          unit: 'points',
          auto: 'points',
          perItem: 4,
          why: { kind: 'share', from: 'sprints', pointed: 12, finished: 12 },
        },
        {
          team: 'Beta',
          unit: 'count',
          auto: 'count',
          perItem: null,
          why: { kind: 'few', from: 'sprints', finished: 8 },
        },
      ],
      unit: 'points',
      mixed: false,
      level: 1,
      external: new Set(),
    };
    const part = (team: string) => ({ team, unit: 'items' }) as TeamPart;
    expect(estimateWhy(units, { unit: 'items', leftOut: 0, parts: [part('Beta')] })).toMatch(
      /^Beta: Automatic: 8 finished cards/,
    );
    expect(estimateWhy(units, { unit: 'items', leftOut: 0, parts: [part('Alpha')] })).toMatch(/^Estimated in items/);
    expect(estimateWhy(units, { unit: 'items', leftOut: 0 })).toMatch(/^Estimated in items/);
    expect(estimateWhy(units, { unit: 'pts', leftOut: 0 })).toBe(unitWhy(units));
    expect(estimateWhy(units, { unit: 'pts', leftOut: 3 })).toMatch(/3 items/);
  });

  it('names in the line what the estimate leaves out', () => {
    const closed = { state_category: 'completed', closed: '2026-01-20T10:00:00Z' } as const;
    const teams = {
      fallback: 'Alpha',
      teams: [{ team: 'Alpha', iterations: cols.slice(0, 2).map((c) => ({ ...c, path: c.path ?? '' })) }],
      owner: new Map<number, string>(),
    };
    const work = [item(1, closed), item(2), item(3, { points: null }), item(4, { points: 0 })];
    const asOf = '2026-01-29T00:00:00Z';
    const f = estimated(teamsForecast(work, teams, asOf));
    expect(f).toMatchObject({ unit: 'pts', remaining: 2, leftOut: 2 });
    expect(teamsForecastText(f!, asOf)).toMatch(/2 items/);
    expect(forecast(work, cols, asOf)).toMatchObject({ unit: 'pts', remaining: 2, leftOut: 2 });
  });
});
