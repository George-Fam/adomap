import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { Profile } from '../../api/generated/Profile';
import { blockedRows, dependencyRows, summary } from './model';

const mk = (id: number, o: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: `t${id}`,
  item_type: 'Story',
  state: 'Active',
  state_category: 'in_progress',
  parent: null,
  iteration: '',
  tags: [],
  points: null,
  priority: null,
  assignee: null,
  url: '',
  blocked_reason: null,
  external_owner: null,
  changed: null,
  state_changed: null,
  closed: null,
  target: null,
  rank: null,
  ...o,
});

describe('blockers model', () => {
  const profile = { blocked_states: ['Blocked'], dependency_types: ['Ext'] } as unknown as Profile;
  const items = [
    mk(1, { item_type: 'Feature' }),
    mk(2, { parent: 1, state: 'Blocked', state_changed: '2026-01-01T00:00:00Z' }),
    mk(3, { parent: 1 }),
    mk(4, { parent: 1, state_category: 'completed' }),
    mk(5, { parent: 1, item_type: 'Ext', target: '2026-01-10T00:00:00Z' }),
    mk(6, { item_type: 'Ext', state_category: 'completed' }),
  ];
  const inp = {
    byId: new Map(items.map((i) => [i.id, i])),
    profile,
    links: { before: new Map([[3, [2]]]), after: new Map([[2, [3]]]) },
    asOf: '2026-01-21T00:00:00Z',
    cardIds: new Set([2, 3, 4]),
  };
  it('ages blocked items and counts what they hold up', () => {
    const rows = blockedRows(inp);
    expect(rows.map((r) => [r.item.id, r.age, r.holdsUp])).toEqual([[2, 20, 1]]);
    expect(summary(rows, 1)).toBe('1 blocked · 1 open external dependency · oldest 20 days');
  });
  it('splits dependencies, flags late, counts affected siblings', () => {
    const { open, closed } = dependencyRows(inp);
    expect(open.map((r) => [r.item.id, r.late, r.affects])).toEqual([[5, true, 2]]);
    expect(closed.map((r) => r.item.id)).toEqual([6]);
  });
});
