import { describe, expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { viewContext } from '../context';
import { linkDetails } from './linkDetails';

const profile = {
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  types: [],
  fields: {},
  hidden_types: ['Task'],
  hidden_states: [],
  blocked_states: [],
  dependency_types: [],
} as unknown as Profile;
const feature = (id: number, over: Partial<WorkItem> = {}): WorkItem => workItem(id, { item_type: 'Feature', ...over });
const task = (id: number, parent: number): WorkItem => workItem(id, { item_type: 'Task', parent });

function contextOf(items: WorkItem[], links: Array<[number, number]>) {
  const snapshot = {
    items,
    dependencies: links.map(([predecessor, successor]) => ({ predecessor, successor })),
    iterations: [{ path: 'P\\S1', name: 'S1', start: '2026-01-05T00:00:00Z', finish: '2026-01-16T00:00:00Z' }],
    warnings: [],
    teams: [],
  } as unknown as Snapshot;
  return viewContext(snapshot, profile, null, { groupLevel: 0, cardLevel: 0 }, true);
}

describe('linkDetails', () => {
  it('names the items inside either card, and nothing for a link between the cards themselves', () => {
    const items = [feature(1), feature(2), feature(3), task(10, 1), task(11, 1), task(20, 2)];
    const links: Array<[number, number]> = [
      [10, 2],
      [11, 20],
      [1, 2],
      [2, 3],
    ];
    const d = linkDetails(contextOf(items, links), 2);
    expect(d.before.get(1)?.through).toEqual([
      { there: 10, here: null },
      { there: 11, here: 20 },
    ]);
    expect(d.after.get(3)?.through).toEqual([]);
    const other = linkDetails(contextOf(items, links), 1);
    expect(other.after.get(2)?.through).toEqual([
      { there: null, here: 10 },
      { there: 20, here: 11 },
    ]);
  });

  it('leaves a finished card to the "still open" line, and satisfied links out', () => {
    const done = { state_category: 'completed' } as const;
    const items = [feature(1, done), feature(2), feature(3, done), task(10, 1)];
    const links: Array<[number, number]> = [
      [10, 2],
      [3, 2],
    ];
    const ctx = contextOf(items, links);
    expect(linkDetails(ctx, 2).before.get(1)?.through).toEqual([]);
    expect(linkDetails(ctx, 2).before.has(3)).toBe(false);
    expect(linkDetails(ctx, 1).after.get(2)?.through).toEqual([{ there: null, here: 10 }]);
  });

  it('still names the item inside the open card when the finished card is named already', () => {
    const items = [feature(1, { state_category: 'completed' }), feature(2), task(10, 1), task(11, 1), task(20, 2)];
    const ctx = contextOf(items, [
      [10, 20],
      [11, 20],
    ]);
    expect(linkDetails(ctx, 2).before.get(1)?.through).toEqual([{ there: null, here: 20 }]);
  });

  it('names three items at most and counts the rest', () => {
    const inside = [10, 11, 12, 13, 14];
    const items = [feature(1), feature(2), ...inside.map((id) => task(id, 1))];
    const pairs = (ids: number[]) => ids.map((id): [number, number] => [id, 2]);
    const five = linkDetails(contextOf(items, pairs(inside)), 2).before.get(1);
    expect(five?.through.map((t) => t.there)).toEqual([10, 11, 12]);
    expect(five?.more).toBe(2);
    expect(linkDetails(contextOf(items, pairs([10, 11, 12])), 2).before.get(1)?.more).toBe(0);
  });

  it('carries the planning conflict to both ends, and only the dates for a linked task itself', () => {
    const items = [feature(1), feature(2, { iteration: 'P\\S1' }), task(10, 1)];
    const ctx = contextOf(items, [[10, 2]]);
    expect(linkDetails(ctx, 2).before.get(1)?.conflict).toBe('unplanned');
    expect(linkDetails(ctx, 1).after.get(2)?.conflict).toBe('unplanned');
    expect(linkDetails(ctx, 10).after.get(2)).toMatchObject({ through: [], conflict: null, dates: [{ days: null }] });
  });

  it('compares the dates of the linked items, not of their cards, and puts the longest risk first', () => {
    const items = [
      feature(1, { target: '2026-01-01T00:00:00Z' }),
      feature(2, { iteration: 'P\\S1' }),
      { ...task(10, 1), target: '2026-01-08T00:00:00Z' },
      { ...task(11, 1), target: '2026-01-20T00:00:00Z' },
    ];
    const ctx = contextOf(items, [
      [10, 2],
      [11, 2],
      [1, 2],
    ]);
    const detail = linkDetails(ctx, 2).before.get(1);
    expect(detail?.dates.map((d) => [d.pred, d.days])).toEqual([
      [11, 15],
      [10, 3],
    ]);
    expect(linkDetails(ctx, 10).after.get(2)?.dates[0]?.days).toBe(3);
  });
});
