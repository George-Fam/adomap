import { describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import type { MapColumn } from '../../domain/mapModel';
import { forecast, summarize } from './model';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const item = (id: number, o: Partial<WorkItem> = {}): WorkItem =>
  workItem(id, { state: 'Active', state_category: 'in_progress', points: 2, ...o });
const cols: MapColumn[] = [
  { path: 'P\\S1', name: 'S1', start: '2026-01-01', finish: '2026-01-14' },
  { path: 'P\\S2', name: 'S2', start: '2026-01-15', finish: '2026-01-28' },
  { path: 'P\\S3', name: 'S3', start: '2026-01-29', finish: '2026-02-11' },
  { path: null, name: 'Unplanned', start: null, finish: null },
];

describe('forecast', () => {
  it('divides remaining by the average closed per completed sprint', () => {
    const work = [
      item(1, { state_category: 'completed', closed: '2026-01-10T10:00:00Z' }),
      item(2, { state_category: 'completed', closed: '2026-01-20T10:00:00Z' }),
      item(3, { state_category: 'completed', closed: '2026-01-25T10:00:00Z' }),
      item(4),
      item(5),
      item(6),
      item(7),
    ];
    const f = forecast(work, cols, '2026-01-29T00:00:00Z');
    expect(f).toMatchObject({ unit: 'pts', perSprint: 3, remaining: 8, sprints: 3 });
  });
  it('is null without completed sprints or closed dates', () => {
    expect(forecast([item(1)], cols, '2026-01-05T00:00:00Z')).toBeNull();
    expect(forecast([item(1)], cols, '2026-03-01T00:00:00Z')).toBeNull();
  });
});

describe('summarize span', () => {
  it('spans open work columns and flags unplanned', () => {
    const profile = { blocked_states: ['Blocked'], dependency_types: [] } as never;
    const col = (p: string): number => cols.findIndex((c) => c.path === p) as number;
    const work = [
      item(1, { iteration: 'P\\S2' }),
      item(2, { iteration: 'P\\S3', state: 'Blocked' }),
      item(3, { iteration: 'P\\S1', state_category: 'completed' }),
      item(4, { iteration: '' }),
    ];
    const s = summarize(work, work, profile, '2026-01-01T00:00:00Z', (i) => (i ? col(i) : 3), 3);
    expect(s).toMatchObject({ first: 1, last: 2, unplanned: true, blocked: 1 });
  });
});
