import { describe, expect, it } from 'vitest';
import type { Share } from '../../domain/pace/progress';
import { workItem } from '../../testing/workItem';
import { groupProgress } from './group';

describe('groupProgress', () => {
  const open = workItem(1, { state_category: 'in_progress' });
  const finished = workItem(2, { state_category: 'completed' });
  const removed = workItem(3, { state_category: 'removed' });
  const half: Share = { unit: 'count', total: 8, done: 4, inProgress: 0, blocked: 0 };

  it('says in the count that done cards are hidden', () => {
    const p = groupProgress([open, finished, removed], [open], half);
    expect(p.text).toBe('1 of 2 cards · 50%');
    expect(p.title).toBeDefined();
  });

  it('gives a plain count with done cards listed', () => {
    const p = groupProgress([open, finished, removed], [open, finished, removed], half);
    expect(p.text).toBe('2 cards · 50%');
    expect(p.title).toBeUndefined();
  });
});
