import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import { classify, defaultSprint, recentAverage, summarize } from './model';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const profile = { blocked_states: ['Blocked'] } as unknown as Profile;
const item = (o: Partial<WorkItem>): WorkItem =>
  ({ id: 1, state: 'New', state_category: 'proposed', points: 2, closed: null, ...o }) as WorkItem;
const col = (name: string, start: string | null, finish: string | null): MapColumn => ({
  path: `P\\${name}`,
  name,
  start,
  finish,
});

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

  it('picks the default sprint', () => {
    const cols = [
      col('S1', '2026-05-01T00:00:00Z', '2026-05-14T00:00:00Z'),
      col('S2', '2026-05-15T00:00:00Z', '2026-05-28T00:00:00Z'),
      col('S3', '2026-06-01T00:00:00Z', '2026-06-14T00:00:00Z'),
    ];
    expect(defaultSprint(cols, '2026-05-20T00:00:00Z', [])).toBe(1);
    expect(defaultSprint(cols, '2026-05-30T00:00:00Z', [])).toBe(1);
    const nodates = cols.map((c) => ({ ...c, start: null, finish: null }));
    expect(defaultSprint(nodates, '2026-05-30T00:00:00Z', [false, true, true])).toBe(1);
  });

  it('averages the last three', () => {
    expect(recentAverage([1, 10, 20, 30])).toBe(20);
    expect(recentAverage([])).toBeNull();
  });
});
