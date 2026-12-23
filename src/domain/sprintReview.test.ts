import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../api/generated/Profile';
import type { WorkItem } from '../api/generated/WorkItem';
import { classify, recentAverage, summarize } from './sprintReview';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const profile = { blocked_states: ['Blocked'] } as unknown as Profile;
const item = (o: Partial<WorkItem>): WorkItem =>
  ({ id: 1, state: 'New', state_category: 'proposed', points: 2, closed: null, ...o }) as WorkItem;

describe('sprint model', () => {
  it('splits done on time, late and blocked', () => {
    const fin = '2026-05-14T00:00:00Z';
    expect(classify(item({ state_category: 'completed', closed: '2026-05-14T15:00:00Z' }), fin, profile)).toBe('done');
    expect(classify(item({ state_category: 'completed', closed: '2026-05-20T00:00:00Z' }), fin, profile)).toBe('late');
    expect(classify(item({ state_category: 'completed' }), fin, profile)).toBe('done');
    expect(classify(item({ state: 'Blocked' }), fin, profile)).toBe('blocked');
    const s = summarize([item({}), item({ state_category: 'removed' })], fin, profile);
    expect(s.notStarted.points).toBe(2);
    expect(s.removed.count).toBe(1);
  });

  it('treats the finish date as a whole day', () => {
    const fin = '2026-01-15T00:00:00Z';
    const onLastDay = item({ state_category: 'completed', closed: '2026-01-15T16:00:00Z' });
    const nextDay = item({ state_category: 'completed', closed: '2026-01-16T09:00:00Z' });
    expect(classify(onLastDay, fin, profile)).toBe('done');
    expect(classify(nextDay, fin, profile)).toBe('late');
  });

  it('averages the last three', () => {
    expect(recentAverage([1, 10, 20, 30])).toBe(20);
    expect(recentAverage([])).toBeNull();
  });
});
