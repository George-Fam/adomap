import { describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { longestChain, sequentialDays } from './criticalPath';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const item = (o: Partial<WorkItem>): WorkItem =>
  ({ id: 1, state: 'New', state_category: 'proposed', points: 2, activated: null, ...o }) as WorkItem;
const NOW = Date.parse('2026-04-20T12:00:00Z');

describe('sequentialDays', () => {
  it('gives each open item the median cycle time', () => {
    expect(sequentialDays([item({}), item({ id: 2 })], 4, NOW)).toEqual([4, 4]);
  });

  it('counts only what is left of an item in progress, at least a day', () => {
    const chain = [
      item({ state_category: 'in_progress', activated: '2026-04-18T09:00:00Z' }),
      item({ id: 2, state_category: 'in_progress', activated: '2026-04-01T09:00:00Z' }),
      item({ id: 3 }),
    ];
    expect(sequentialDays(chain, 4, NOW)).toEqual([2, 1, 4]);
  });

  it('takes the whole median for an item in progress without an activated date, and at least a day', () => {
    expect(sequentialDays([item({ state_category: 'in_progress' })], 3, NOW)).toEqual([3]);
    expect(sequentialDays([item({})], 0, NOW)).toEqual([1]);
  });
});

describe('longestChain', () => {
  it('follows 20,000 items of one sprint that wait on each other', () => {
    const items = Array.from({ length: 20000 }, (_, i) => item({ id: i + 1 }));
    const chain = longestChain(items, new Map(items.map((it) => [it.id, [it.id + 1]])));
    expect([chain.length, chain[0]?.id, chain.at(-1)?.id]).toEqual([20000, 1, 20000]);
  });

  it('takes the most points, then the most items, and leaves a loop once', () => {
    const items = [1, 2, 3, 4, 5].map((id) => item({ id, points: id === 5 ? 4 : 2 }));
    const ids = (after: Array<[number, number[]]>): number[] => longestChain(items, new Map(after)).map((it) => it.id);
    expect(
      ids([
        [1, [5, 2]],
        [2, [3]],
      ]),
    ).toEqual([1, 2, 3]);
    expect(
      ids([
        [1, [2]],
        [2, [3]],
        [3, [1]],
      ]),
    ).toEqual([1, 2, 3]);
  });

  it('prefers linked items to one item with more points', () => {
    const items = [1, 1, 5].map((points, i) => item({ id: i + 1, points }));
    expect(longestChain(items, new Map([[1, [2]]])).map((it) => it.id)).toEqual([1, 2]);
  });
});
