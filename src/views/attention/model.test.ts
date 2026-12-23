import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { dueCheck, sprintsByPath } from '../../domain/due';
import type { MapColumn } from '../../domain/mapModel';
import {
  currentColumn,
  runRules,
  ruleDoneLate,
  ruleLateTarget,
  ruleMismatch,
  ruleNext,
  ruleStale,
  undatedItems,
  type AttentionInput,
} from './model';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

function item(id: number, over: Partial<WorkItem> = {}): WorkItem {
  return workItem(id, { state: 'Active', state_category: 'in_progress', points: 1, assignee: 'a', ...over });
}

const columns: MapColumn[] = [
  { path: 'P\\S1', name: 'S1', start: '2026-01-01T00:00:00Z', finish: '2026-01-15T00:00:00Z' },
  { path: 'P\\S2', name: 'S2', start: '2026-01-15T00:00:00Z', finish: '2026-02-01T00:00:00Z' },
  { path: null, name: 'Unplanned', start: null, finish: null },
];

function input(items: WorkItem[], over: Partial<AttentionInput> = {}): AttentionInput {
  const profile = {
    fields: { changed_date: 'c', closed_date: 'x', points: 'p', target_date: 't', blocked_reason: null },
    blocked_states: [],
  } as unknown as Profile;
  return {
    items,
    cards: items.map((i) => ({
      item: i,
      column:
        columns.findIndex((c) => c.path === i.iteration) < 0
          ? columns.length - 1
          : columns.findIndex((c) => c.path === i.iteration),
      grouped: true,
    })),
    columns,
    profile,
    asOf: '2026-01-20T00:00:00Z',
    ready: new Set(items.map((i) => i.id)),
    staleDays: 14,
    sprints: sprintsByPath(over.columns ?? columns),
    ...over,
  };
}

describe('attention rules', () => {
  it('stale honours the threshold and sorts oldest first', () => {
    const items = [item(1, { changed: '2026-01-10T00:00:00Z' }), item(2, { changed: '2026-01-01T00:00:00Z' })];
    expect(ruleStale(input(items)).map((h) => h.id)).toEqual([2]);
    expect(ruleStale(input(items, { staleDays: 7 })).map((h) => [h.id, h.detail])).toEqual([
      [2, '19 days'],
      [1, '10 days'],
    ]);
  });

  it('mismatch flags done parents with open children and proposed parents with all done', () => {
    const items = [
      item(1, { state_category: 'completed' }),
      item(2, { parent: 1 }),
      item(3, { state_category: 'proposed' }),
      item(4, { parent: 3, state_category: 'completed' }),
      item(5),
      item(6, { parent: 5 }),
    ];
    expect(ruleMismatch(input(items)).map((h) => h.id)).toEqual([1, 3]);
  });

  it('next skips planned cards and orders by rank, priority, id', () => {
    const items = [
      item(1, { rank: 5, state_category: 'proposed' }),
      item(2, { rank: 2, state_category: 'proposed' }),
      item(3, { rank: 2, priority: 1, state_category: 'proposed' }),
      item(4, { iteration: 'P\\S2' }),
    ];
    expect(ruleNext(input(items)).map((h) => h.id)).toEqual([3, 2, 1]);
  });

  it('treats the finish date as a whole day, like the sprint view', () => {
    const last = '2026-01-15T00:00:00Z';
    const onLastDay = item(1, { state_category: 'completed', iteration: 'P\\S1', closed: '2026-01-15T16:00:00Z' });
    const nextDay = item(2, { state_category: 'completed', iteration: 'P\\S1', closed: '2026-01-16T09:00:00Z' });
    expect(ruleDoneLate(input([onLastDay, nextDay], { asOf: last })).map((h) => h.id)).toEqual([2]);
    expect(currentColumn(columns.slice(0, 1), '2026-01-15T12:00:00Z')).toBe(0);
    expect(currentColumn(columns.slice(0, 1), '2026-01-16T00:00:00Z')).toBe(-1);
    const touching: MapColumn[] = [
      { path: 'P\\S1', name: 'S1', start: '2026-01-01T00:00:00Z', finish: '2026-01-15T00:00:00Z' },
      { path: 'P\\S2', name: 'S2', start: '2026-01-15T00:00:00Z', finish: '2026-01-29T00:00:00Z' },
    ];
    expect(currentColumn(touching, '2026-01-15T10:00:00Z')).toBe(1);
  });

  it('switches rules off when data is absent', () => {
    const off = runRules(input([item(1)]))
      .filter((r) => r.off !== null)
      .map((r) => r.key);
    expect(off).toEqual(['blockedNoReason']);
    const noDates = runRules(
      input([item(1)], { columns: [{ path: null, name: 'Unplanned', start: null, finish: null }] }),
    );
    expect(noDates.find((r) => r.key === 'carryOver')?.off).not.toBeNull();
  });
});

describe('late', () => {
  const S1 = 'P\\S1';
  const past = '2026-01-18T00:00:00Z';
  const ahead = '2026-02-10T00:00:00Z';
  const check = (over: Partial<WorkItem>) => dueCheck(item(1, over), sprintsByPath(columns), '2026-01-20T12:00:00Z');

  it('goes by the target date alone when there is one', () => {
    expect(check({ target: past, iteration: 'P\\S2' }).late).toEqual({ days: 2, due: past, sprint: null });
    expect(check({ target: past, iteration: S1 }).late).toEqual({ days: 2, due: past, sprint: null });
    expect(check({ target: ahead, iteration: S1 })).toEqual({ late: null, leftIn: 'S1', known: true });
  });

  it('goes by the end of its own sprint without a target', () => {
    expect(check({ iteration: S1 }).late).toEqual({ days: 5, due: '2026-01-15T00:00:00Z', sprint: 'S1' });
    expect(check({ iteration: 'P\\S2' })).toEqual({ late: null, leftIn: null, known: true });
  });

  it('knows the sprints of other teams', () => {
    const other = { path: 'P\\T1', name: 'T1', start: null, finish: '2026-01-10T00:00:00Z' };
    const sprints = sprintsByPath(columns, [{ iterations: [other] }]);
    expect(dueCheck(item(1, { iteration: 'P\\T1' }), sprints, '2026-01-20T12:00:00Z').late?.sprint).toBe('T1');
  });

  it('tells an item without any date apart from one on time, and leaves done items out', () => {
    expect(check({ iteration: 'P\\Later' })).toEqual({ late: null, leftIn: null, known: false });
    const done = item(3, { state_category: 'completed', iteration: S1, target: past });
    expect(undatedItems(input([item(1), item(2, { iteration: 'P\\S2' }), done]))).toEqual([1]);
    expect(dueCheck(done, sprintsByPath(columns), '2026-01-20T12:00:00Z').late).toBeNull();
  });
});

describe('late target in the user zone', () => {
  const late = (target: string, asOf: string): string[] =>
    ruleLateTarget(input([item(1, { target })], { asOf })).map((h) => h.detail);
  const local = (y: number, mo: number, d: number, h: number, mi: number): string =>
    new Date(y, mo - 1, d, h, mi).toISOString();

  afterEach(() => vi.stubEnv('TZ', 'UTC'));

  it.each(['America/Los_Angeles', 'Asia/Tokyo'])('flags a target only once its day is over in %s', (tz) => {
    vi.stubEnv('TZ', tz);
    const target = '2026-01-15T00:00:00Z';
    expect(late(target, local(2026, 1, 15, 23, 30))).toEqual([]);
    expect(late(target, local(2026, 1, 16, 0, 30))).toEqual(['target passed 1 day ago']);
  });

  it('reads a target set as local midnight in Europe/Paris', () => {
    vi.stubEnv('TZ', 'Europe/Paris');
    const target = '2026-01-14T23:00:00Z';
    expect(late(target, local(2026, 1, 15, 23, 30))).toEqual([]);
    expect(late(target, local(2026, 1, 16, 0, 30))).toEqual(['target passed 1 day ago']);
  });

  it('counts whole calendar days across DST changes', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    expect(late('2026-03-07T00:00:00Z', local(2026, 3, 9, 0, 30))).toEqual(['target passed 2 days ago']);
    expect(late('2026-10-31T00:00:00Z', local(2026, 11, 1, 23, 30))).toEqual(['target passed 1 day ago']);
  });
});
