import { describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../../../api/generated/WorkItem';
import { sequentialDays } from './critical-path';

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
