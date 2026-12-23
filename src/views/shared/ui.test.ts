import { expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import type { ViewContext } from '../contract';
import { noCardsHint } from './ui';

const profile = {
  levels: ['Initiative', 'Epic', 'Feature', 'Story'].map((t) => ({ name: t, types: [t] })),
  hidden_types: [],
  hidden_states: ['Removed'],
} as unknown as Profile;

const offered = (groupLevel: number, cardLevel: number, items: WorkItem[]): number | undefined =>
  noCardsHint({
    profile,
    model: { groupLevel, cardLevel },
    byId: new Map(items.map((i) => [i.id, i])),
  } as unknown as ViewContext).other?.level;

it('offers a level that fits the rows first, else the nearest above them, and only one with cards to show', () => {
  const epic = workItem(1, { item_type: 'Epic' });
  const feature = workItem(2, { item_type: 'Feature' });
  const removed = workItem(3, { item_type: 'Story', state: 'Removed' });
  expect(offered(2, 3, [epic, feature])).toBe(2);
  expect(offered(1, 3, [epic, feature])).toBe(2);
  expect(offered(3, 3, [workItem(4, { item_type: 'Initiative' }), epic])).toBe(1);
  expect(offered(2, 2, [epic, removed])).toBe(1);
  expect(offered(2, 2, [removed])).toBeUndefined();
});
