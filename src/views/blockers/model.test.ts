import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import type { Profile } from '../../api/generated/Profile';
import { sprintsByPath } from '../../domain/due';
import { linksOf } from '../../domain/workspace';
import { blockedRows, dependencyRows, summary } from './model';

const mk = (id: number, o: Partial<WorkItem> = {}): WorkItem =>
  workItem(id, { state: 'Active', state_category: 'in_progress', ...o });

describe('blockers model', () => {
  const profile = { blocked_states: ['Blocked'], dependency_types: ['Ext'] } as unknown as Profile;
  const items = [
    mk(1, { item_type: 'Feature' }),
    mk(2, { parent: 1, state: 'Blocked', state_changed: '2026-01-01T00:00:00Z' }),
    mk(3, { parent: 1 }),
    mk(4, { parent: 1, state_category: 'completed' }),
    mk(5, { parent: 1, item_type: 'Ext', target: '2026-01-10T00:00:00Z' }),
    mk(7, { item_type: 'Ext', iteration: 'P\\S1' }),
    mk(8, { item_type: 'Ext', iteration: 'P\\S1', target: '2026-02-10T00:00:00Z' }),
    mk(6, { item_type: 'Ext', state_category: 'completed' }),
  ];
  const inp = {
    byId: new Map(items.map((i) => [i.id, i])),
    profile,
    links: { ...linksOf([[2, 3]]), open: linksOf([[2, 3]]) },
    sprints: sprintsByPath([{ path: 'P\\S1', name: 'S1', start: null, finish: '2026-01-12T00:00:00Z' }]),
    openItemLinks: {
      ...linksOf([
        [1, 3],
        [2, 3],
      ]),
      through: new Set<number>(),
      exact: [],
      held: [],
    },
    asOf: '2026-01-21T00:00:00Z',
    cardIds: new Set([2, 3, 4]),
    isOwn: () => true,
  };
  it('ages blocked items and counts what they hold up', () => {
    const rows = blockedRows(inp);
    expect(rows.map((r) => [r.item.id, r.age, r.holdsUp])).toEqual([[2, 20, 1]]);
    expect(summary(rows, dependencyRows(inp).open.slice(0, 1))).toBe(
      '1 blocked · 1 open external dependency · oldest 20 days',
    );
  });
  it('tells open items waiting by links from open items below', () => {
    const rows = blockedRows({ ...inp, profile: { ...profile, blocked_states: ['Blocked', 'Active'] } });
    const one = rows.find((r) => r.item.id === 1);
    expect([one?.waiting, one?.openBelow]).toEqual([[3], 3]);
  });
  it('splits dependencies, flags late by target or ended sprint, counts affected siblings', () => {
    const { open, closed } = dependencyRows(inp);
    expect(open.map((r) => [r.item.id, r.late !== null, r.affects])).toEqual([
      [5, true, 2],
      [7, true, 0],
      [8, false, 0],
    ]);
    expect(closed.map((r) => r.item.id)).toEqual([6]);
  });
});
