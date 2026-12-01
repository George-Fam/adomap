import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../api/generated/WorkItem';
import { buildForest } from './hierarchy';

const item = (id: number, parent: number | null): WorkItem => ({
  id,
  title: `Item ${id}`,
  item_type: 'User Story',
  state: 'New',
  state_category: 'proposed',
  parent,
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
});

describe('buildForest', () => {
  it('nests children under their parent', () => {
    const [root] = buildForest([item(1, null), item(2, 1), item(3, 2)]);
    expect(root?.item.id).toBe(1);
    expect(root?.children[0]?.children[0]?.item.id).toBe(3);
  });
  it('treats an item whose parent was not fetched as a root', () => {
    expect(buildForest([item(5, 99)]).map((n) => n.item.id)).toEqual([5]);
  });
});
