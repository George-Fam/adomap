import type { WorkItem } from '../api/generated/WorkItem';

/** A synthetic work item for tests: open, no parent, every optional field empty. `over` wins. */
export function workItem(id: number, over: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    title: `t${id}`,
    item_type: 'Story',
    state: 'New',
    state_category: 'proposed',
    parent: null,
    iteration: '',
    tags: [],
    points: null,
    priority: null,
    assignee: null,
    url: '',
    blocked_reason: null,
    blocked_flag: false,
    external_owner: null,
    changed: null,
    state_changed: null,
    activated: null,
    closed: null,
    target: null,
    rank: null,
    teams: [],
    ...over,
  };
}
