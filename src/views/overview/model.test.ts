import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { sprintsByPath } from '../../domain/due';
import type { MapColumn, MapModel } from '../../domain/mapModel';
import { workItem } from '../../testing/workItem';
import { overviewSignals } from './model';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const columns: MapColumn[] = [
  { path: 'P\\S1', name: 'S1', start: '2026-01-01T00:00:00Z', finish: '2026-01-08T00:00:00Z' },
  { path: 'P\\S2', name: 'S2', start: '2026-01-08T00:00:00Z', finish: '2026-01-15T00:00:00Z' },
  { path: 'P\\S3', name: 'S3', start: '2026-01-15T00:00:00Z', finish: '2026-02-01T00:00:00Z' },
];
const profile = {
  fields: { changed_date: 'c', target_date: 't', points: 'p' },
  blocked_states: ['Held'],
  dependency_types: ['Dependency'],
  levels: [{ name: 'Stories', types: ['Story'] }],
  hidden_types: [],
} as unknown as Profile;

function ctx(items: WorkItem[], p: Profile = profile) {
  const model = {
    columns,
    groups: [{ item: null, cells: [items.filter((i) => i.item_type === 'Story'), [], []] }],
    groupLevel: 0,
    cardLevel: 0,
    waves: null,
    cycles: [],
    edges: [],
    openLinks: [],
  } as unknown as MapModel;
  return {
    model,
    profile: p,
    byId: new Map(items.map((i) => [i.id, i])),
    links: { before: new Map(), after: new Map(), open: { before: new Map(), after: new Map() } },
    openItemLinks: { before: new Map(), after: new Map(), through: new Set<number>(), exact: [], held: [] },
    ready: new Set<number>(),
    isOwn: () => true,
    sprints: sprintsByPath(columns),
    asOf: '2026-01-20T12:00:00Z',
  };
}

describe('overviewSignals', () => {
  it('merges targets and ended sprints into Late, and names the latest item', () => {
    const s = overviewSignals(
      ctx([
        workItem(1, { target: '2026-01-18' }),
        workItem(2, { target: '2026-01-10' }),
        workItem(3, { iteration: 'P\\S2' }),
        workItem(4, { iteration: 'P\\S1' }),
        workItem(5, { iteration: 'P\\S3' }),
        workItem(6),
      ]),
    );
    expect(s.late).toMatchObject({ count: 4, undated: 1, worst: { item: { id: 4 }, detail: 'S1 ended 12 days ago' } });
  });

  it('counts held up, stale at Attention’s threshold, and done cards', () => {
    const s = overviewSignals(
      ctx([
        workItem(1, { state: 'Held', state_changed: '2026-01-15T12:00:00Z' }),
        workItem(2, { state: 'Held', state_changed: '2026-01-05T12:00:00Z' }),
        workItem(3, { item_type: 'Dependency' }),
        workItem(4, { state_category: 'in_progress', changed: '2026-01-10T12:00:00Z' }),
        workItem(5, { state_category: 'in_progress', changed: '2026-01-01T12:00:00Z' }),
        workItem(6, { state_category: 'in_progress', changed: '2026-01-15T12:00:00Z' }),
        workItem(7, { state_category: 'completed' }),
      ]),
    );
    expect(s.heldUp).toMatchObject({ count: 3, blocked: 2, dependencies: 1, worst: { item: { id: 2 } } });
    expect(s.heldUp.worst?.detail).toBe('15 days in Held');
    expect(s.stale).toMatchObject({ count: 1, worst: { item: { id: 5 }, detail: '19 days' } });
    expect(s.done).toMatchObject({ count: 6, done: 1 });
  });

  it('is off when the profile lacks the field', () => {
    const bare = { ...profile, fields: { changed_date: null, target_date: null, points: null } } as unknown as Profile;
    const s = overviewSignals(ctx([workItem(1, { target: '2026-01-10' })], bare));
    expect(s.late.off).toBeNull();
    expect(s.stale.off).toBe('Needs the changed date field in the profile.');
  });
});
