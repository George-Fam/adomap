import { describe, expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import { currentColumn, runRules, ruleDoneLate, ruleMismatch, ruleNext, ruleStale, type AttentionInput } from './model';

function item(id: number, over: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    title: `t${id}`,
    item_type: 'Story',
    state: 'Active',
    state_category: 'in_progress',
    parent: null,
    iteration: '',
    tags: [],
    points: 1,
    priority: null,
    assignee: 'a',
    url: '',
    blocked_reason: null,
    external_owner: null,
    changed: null,
    state_changed: null,
    closed: null,
    target: null,
    rank: null,
    ...over,
  };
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
