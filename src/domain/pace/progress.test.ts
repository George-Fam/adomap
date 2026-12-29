import { describe, expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import type { MapModel } from '../mapModel';
import { groupShare, groupWorkFinder, itemShare, type ShareScope } from './progress';

const profile = {
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
    { name: 'Tasks', types: ['Task'] },
  ],
  hidden_types: [],
  hidden_states: [],
} as unknown as Profile;
const scope = (level: number | null): ShareScope => ({
  profile,
  units: { teams: [], unit: 'count', mixed: false, level, external: new Set() },
  isOwn: (it) => !it.teams?.includes('Other'),
});
const feature = workItem(1, { item_type: 'Feature', points: 40 });
const done = { state_category: 'completed' } as const;
const active = { state_category: 'in_progress' } as const;
const story = (id: number, points: number | null, o: Partial<WorkItem> = {}) =>
  workItem(id, { parent: 1, points, ...o });

describe('the one measure of progress', () => {
  const below = [
    story(2, 1, done),
    story(3, 3, active),
    story(4, 6),
    story(5, null, done),
    workItem(6, { item_type: 'Task', parent: 4, points: 20, ...done }),
  ];

  it('is the points of the counted level, done and in progress alike', () => {
    expect(itemShare(feature, below, scope(1))).toEqual({
      unit: 'points',
      total: 10,
      done: 1,
      inProgress: 3,
      blocked: 0,
    });
  });

  it('is all items below when none of the counted ones has points, whatever the item itself has', () => {
    const items = { unit: 'count', total: 5, done: 3, inProgress: 1, blocked: 0 };
    expect(itemShare(feature, below, scope(null))).toEqual(items);
    expect(itemShare(feature, below, scope(0))).toEqual(items);
  });

  it('puts each open item in one part: done before blocked before in progress', () => {
    const isHeld = (it: WorkItem) => it.blocked_flag === true;
    const held = { blocked_flag: true } as const;
    const items = [
      story(2, 1, { ...done, ...held }),
      story(3, 2, { ...active, ...held }),
      story(4, 3, held),
      story(5, 4, active),
    ];
    const part = (level: number | null) => itemShare(feature, items, { ...scope(level), isHeld });
    expect(part(1)).toEqual({ unit: 'points', total: 10, done: 1, inProgress: 4, blocked: 5 });
    expect(part(null)).toEqual({ unit: 'count', total: 4, done: 1, inProgress: 1, blocked: 2 });
  });

  it("leaves another team's items and removed ones out", () => {
    const others = [story(7, 5, { teams: ['Other'] }), story(8, 5, { state_category: 'removed' })];
    expect(itemShare(feature, [...below, ...others], scope(1))).toMatchObject({ total: 10, done: 1 });
  });

  it('is the item itself when all below it is removed or of another team', () => {
    const none = [story(7, 5, { teams: ['Other'] }), story(8, 5, { state_category: 'removed' })];
    const itself = { unit: 'count', total: 1, done: 1, inProgress: 0, blocked: 0 };
    expect(itemShare({ ...feature, ...done }, none, scope(1))).toEqual(itself);
  });

  it('leaves a removed card and the live items below it out of its group', () => {
    const cards = [story(2, 1, done), story(3, null), story(4, null, { state_category: 'removed' })];
    const items = [feature, ...cards, workItem(6, { item_type: 'Task', parent: 4, points: 20 })];
    const model = {
      groupLevel: 0,
      cardLevel: 1,
      columns: [{ path: null, name: 'Unplanned', start: null, finish: null }],
      groups: [{ item: feature, cells: [cards] }],
    } as unknown as MapModel;
    const share = (level: number | null) =>
      groupWorkFinder({ ...scope(level), model }, items)(() => true).map(groupShare);
    expect(share(1)).toEqual([{ unit: 'points', total: 1, done: 1, inProgress: 0, blocked: 0 }]);
    expect(share(null)).toEqual([{ unit: 'count', total: 2, done: 1, inProgress: 0, blocked: 0 }]);
  });
});
