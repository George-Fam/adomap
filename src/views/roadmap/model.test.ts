import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import type { PaceUnits } from '../../domain/pace/teamUnit';
import { childrenIndex } from '../../domain/workspace';
import { columnTimings, computeCard, isUndated, plannedIn, targetPlacer } from './model';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

const cols: MapColumn[] = [
  { path: 'P\\S1', name: 'S1', start: '2026-01-01T00:00:00Z', finish: '2026-01-14T00:00:00Z' },
  { path: 'P\\S2', name: 'S2', start: '2026-01-15T00:00:00Z', finish: '2026-01-28T00:00:00Z' },
  { path: null, name: 'Unplanned', start: null, finish: null },
];
const item = (id: number, p: Partial<WorkItem>): WorkItem =>
  ({
    id,
    title: 't',
    item_type: 'Story',
    state: 'New',
    state_category: 'proposed',
    parent: null,
    iteration: '',
    tags: [],
    points: null,
    target: null,
    ...p,
  }) as WorkItem;
const profile = {
  blocked_states: ['Blocked'],
  dependency_types: ['Dep'],
  hidden_types: [],
  hidden_states: [],
  levels: [{ types: ['Feature'] }, { types: ['Story'] }],
} as unknown as Profile;
const units: PaceUnits = { teams: [], unit: 'points', mixed: false, level: 1, external: new Set() };

describe('roadmap model', () => {
  it('spans descendants and counts hatch, blocked and dependencies', () => {
    const card = item(1, { item_type: 'Feature' });
    const items = [
      card,
      item(2, { parent: 1, iteration: 'P\\S1', state_category: 'completed', points: 3 }),
      item(3, { parent: 1, iteration: 'P\\S2', state: 'Blocked', points: 1 }),
      item(4, { parent: 1, item_type: 'Dep' }),
    ];
    const r = computeCard(card, childrenIndex(items), cols, { profile, units, isOwn: () => true });
    expect(r.span).toEqual({ first: 0, last: 1 });
    expect(r.openUnplanned).toBe(1);
    expect(r.blocked).toBe(1);
    expect(r.openDeps).toBe(1);
    expect(r.pct).toBeCloseTo(0.75);
  });
  it('tells a project without any sprint dates', () => {
    expect(isUndated(cols)).toBe(false);
    expect(isUndated(cols.map((c) => ({ ...c, start: null, finish: null })))).toBe(true);
  });
  it('takes the time of a card from its dated sprints only, and names the undated ones it uses', () => {
    const card = item(1, { iteration: 'P\\S9' });
    const days: Record<string, [number, number] | null> = { 'P\\S1': [0, 10], 'P\\S2': [10, 20], 'P\\U1': null };
    const timeOf = (path: string) => {
      const d = days[path];
      return d ? { start: d[0], end: d[1] } : d;
    };
    const plan = (...paths: string[]) =>
      plannedIn(card, childrenIndex(paths.map((iteration, i) => item(i + 2, { parent: 1, iteration }))), timeOf);
    expect(plan('P\\S2', 'P\\U1', 'P\\S1', 'P')).toEqual({
      paths: new Set(['P\\S2', 'P\\U1', 'P\\S1']),
      dated: { from: 0, lastFrom: 10, to: 20 },
    });
    expect(plan('P\\U1').dated).toBeNull();
    expect(plan('P').paths.size).toBe(0);
  });
  it('places the target by dates, and never at the end of the last sprint when it is later', () => {
    expect(targetPlacer(cols)('2026-01-20T00:00:00Z')?.column).toBe(1);
    expect(targetPlacer(cols)('2027-01-01T00:00:00Z')).toEqual({ column: 1, frac: 1, after: true });
    const later = [...cols.slice(0, 2), { ...(cols[2] as MapColumn), path: 'P\\Later' }, cols[2] as MapColumn];
    expect(targetPlacer(later)('2027-01-01T00:00:00Z')).toEqual({ column: 2, frac: 0, after: true });
    expect(targetPlacer(cols)('2025-06-01T00:00:00Z')).toEqual({ column: 0, frac: 0, after: false });
    expect(targetPlacer(cols)('2026-01-28T00:00:00Z', 'dayEnd')).toMatchObject({ column: 1, after: false });
    const gap: MapColumn[] = [
      { path: 'P\\S1', name: 'S1', start: '2026-01-01T00:00:00Z', finish: '2026-01-10T00:00:00Z' },
      { path: 'P\\S2', name: 'S2', start: '2026-02-01T00:00:00Z', finish: '2026-02-10T00:00:00Z' },
    ];
    expect(targetPlacer(gap)('2026-01-15T00:00:00Z')).toEqual({ column: 0, frac: 1, after: false });
    expect(targetPlacer(gap)('2026-01-28T00:00:00Z')).toEqual({ column: 1, frac: 0, after: false });
  });
  it('keeps the first column in order when columns overlap, and snaps to the latest end in a gap', () => {
    const overlap: MapColumn[] = [
      { path: 'P\\S2', name: 'S2', start: '2026-01-15T00:00:00Z', finish: '2026-01-28T00:00:00Z' },
      { path: 'P\\R1', name: 'R1', start: '2026-01-01T00:00:00Z', finish: '2026-03-31T00:00:00Z' },
    ];
    expect(targetPlacer(overlap)('2026-01-20T00:00:00Z')?.column).toBe(0);
    const nested: MapColumn[] = [
      { path: 'P\\A', name: 'A', start: '2026-01-01T00:00:00Z', finish: '2026-01-19T00:00:00Z' },
      { path: 'P\\B', name: 'B', start: '2026-01-03T00:00:00Z', finish: '2026-01-05T00:00:00Z' },
      { path: 'P\\C', name: 'C', start: '2026-01-25T00:00:00Z', finish: '2026-02-05T00:00:00Z' },
    ];
    expect(targetPlacer(nested)('2026-01-21T00:00:00Z')).toEqual({ column: 0, frac: 1, after: false });
  });
  it('classifies columns', () => {
    expect(columnTimings(cols, '2026-01-20T00:00:00Z')).toEqual(['past', 'current', 'future']);
  });
  it('marks one column current when finish equals the next start', () => {
    const touching: MapColumn[] = [
      { path: 'P\\S1', name: 'S1', start: '2026-01-01T00:00:00Z', finish: '2026-01-15T00:00:00Z' },
      { path: 'P\\S2', name: 'S2', start: '2026-01-15T00:00:00Z', finish: '2026-01-29T00:00:00Z' },
    ];
    expect(columnTimings(touching, '2026-01-15T10:00:00Z')).toEqual(['current', 'future']);
  });
});
