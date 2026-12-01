import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { arrowPath, dependencyChain, hexColor, matchesFilters } from './helpers';

const item = (over: Partial<WorkItem>): WorkItem => ({
  id: 1,
  title: 'Alpha feature',
  item_type: 'Feature',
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
  external_owner: null,
  changed: null,
  state_changed: null,
  closed: null,
  target: null,
  rank: null,
  ...over,
});

describe('matchesFilters', () => {
  it('matches title and id, and hides closed cards on request', () => {
    expect(matchesFilters(item({}), { query: 'alph', showClosed: true })).toBe(true);
    expect(matchesFilters(item({ id: 42 }), { query: '#42', showClosed: true })).toBe(true);
    expect(matchesFilters(item({}), { query: 'zzz', showClosed: true })).toBe(false);
    const done = item({ state_category: 'completed' });
    expect(matchesFilters(done, { query: '', showClosed: false })).toBe(false);
    expect(matchesFilters(done, { query: '', showClosed: true })).toBe(true);
  });
});

describe('dependencyChain', () => {
  it('follows both directions but not siblings', () => {
    const edges = [
      [1, 2],
      [2, 3],
      [4, 3],
    ] as const;
    expect([...dependencyChain(2, edges)].sort()).toEqual([1, 2, 3]);
  });
});

describe('arrowPath and hexColor', () => {
  it('starts at the right edge and ends at the left edge', () => {
    const d = arrowPath({ left: 0, top: 0, width: 10, height: 10 }, { left: 100, top: 20, width: 10, height: 10 });
    expect(d.startsWith('M10 5 ')).toBe(true);
    expect(d.endsWith(' 100 25')).toBe(true);
  });
  it('validates colours', () => {
    expect(hexColor('FF7B00')).toBe('#FF7B00');
    expect(hexColor('red;x')).toBeNull();
  });
});
