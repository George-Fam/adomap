import { describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import type { MapColumn } from '../../domain/mapModel';
import {
  cardWorkFinder,
  columnRanks,
  doneText,
  doneWidth,
  forecast,
  groupRow,
  pointsText,
  rowAfterKey,
  summarize,
} from './model';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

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
  it('is null without completed sprints or closed dates', () => {
    expect(forecast([item(1)], cols, '2026-01-05T00:00:00Z')).toBeNull();
    expect(forecast([item(1)], cols, '2026-03-01T00:00:00Z')).toBeNull();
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
    const s = summarize(work, work, profile, () => false, at, columnRanks(tree), null);
    expect([s.first, s.last].map((i) => tree[i ?? 0]?.name)).toEqual(['S1', 'S3']);
  });
});

describe('doneWidth', () => {
  it('makes room for the longest numbers and keeps the usual width for short ones', () => {
    const tally = (points: number, donePoints: number) => ({ count: 69, done: 40, inProgress: 0, points, donePoints });
    const long = tally(633.5, 536.5);
    expect(`${doneText(long)} ${pointsText(long)}`).toBe('40/69 536.5/633.5 pts');
    expect(doneWidth([tally(20, 8), long])).toBeGreaterThan(10);
    expect(doneWidth([tally(20, 8)])).toBe(8.5);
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
