import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { type GroupCard, groupProgress } from './group';
import type { RoadmapCard } from './model';

const card = (id: number, over: Partial<WorkItem>, count: number, done: number): GroupCard => ({
  card: workItem(id, over),
  d: { count, done, points: 0, donePoints: 0 } as RoadmapCard,
});

describe('groupProgress', () => {
  const open = card(1, { state_category: 'in_progress' }, 4, 0);
  const finished = card(2, { state_category: 'completed' }, 4, 4);
  const removed = card(3, { state_category: 'removed' }, 2, 2);

  it('counts hidden done cards in the percentage and says so in the count', () => {
    const p = groupProgress([open, finished, removed], [open]);
    expect(p.text).toBe('1 of 2 cards · 50%');
    expect(p.title).toBeDefined();
  });

  it('gives the same percentage with done cards listed, and a plain count', () => {
    const p = groupProgress([open, finished, removed], [open, finished, removed]);
    expect(p.text).toBe('2 cards · 50%');
    expect(p.title).toBeUndefined();
  });

  it('ignores a removed card even when live items sit below it', () => {
    expect(groupProgress([open, removed], [open]).text).toBe('1 card · 0%');
  });
});
