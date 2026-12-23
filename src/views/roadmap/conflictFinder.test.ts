import { describe, expect, it, vi } from 'vitest';
import type { Iteration } from '../../api/generated/Iteration';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { viewContext } from '../context';
import { conflictFinder } from './conflictFinder';
import { buildLanes } from './lanes';

vi.stubEnv('TZ', 'UTC');

const profile = {
  levels: [{ name: 'Features', types: ['Feature'] }],
  types: [],
  fields: {},
  hidden_types: [],
  hidden_states: [],
  blocked_states: [],
  dependency_types: [],
} as unknown as Profile;
const sprint = (name: string, start: string | null, finish: string | null): Iteration => ({
  path: `P\\${name}`,
  name,
  start: start && `${start}T00:00:00Z`,
  finish: finish && `${finish}T00:00:00Z`,
});
const a = [
  sprint('A1', '2026-01-05', '2026-01-16'),
  sprint('A2', '2026-01-19', '2026-01-30'),
  sprint('Later', null, null),
];
const b = [sprint('B1', '2026-01-12', '2026-01-30')];
const feature = (id: number, sprintName: string, team = 'A', over: Partial<WorkItem> = {}): WorkItem =>
  workItem(id, { item_type: 'Feature', iteration: sprintName && `P\\${sprintName}`, teams: [team], ...over });

function contextOf(items: WorkItem[], links: Array<[number, number]>, iterations: Iteration[], lanes: boolean) {
  const snapshot = {
    items,
    dependencies: links.map(([predecessor, successor]) => ({ predecessor, successor })),
    iterations,
    warnings: [],
    calendar: null,
    teams: lanes
      ? [
          { project: 'P', team: 'A', iterations: a },
          { project: 'P', team: 'B', iterations: b },
        ]
      : [],
    outside_dependencies: [],
    default_team: null,
    forecast_teams: [],
  } as unknown as Snapshot;
  const ctx = viewContext(snapshot, profile, null, { groupLevel: 0, cardLevel: 0 }, true);
  return { snapshot, ctx: lanes ? { ...ctx, lanes: { snapshot, wholeProject: false } } : ctx };
}

describe('conflictFinder', () => {
  it('names each kind of conflict, and none for a satisfied or a well planned link', () => {
    const items = [
      feature(1, 'A1'),
      feature(2, 'A2'),
      feature(3, 'A2'),
      feature(4, ''),
      feature(5, 'A2', 'A', { state_category: 'completed' }),
    ];
    const links: Array<[number, number]> = [
      [2, 1],
      [2, 3],
      [4, 1],
      [1, 2],
      [5, 1],
    ];
    const conflict = conflictFinder(contextOf(items, links, a, false).ctx);
    expect(links.map(([p, s]) => conflict(p, s))).toEqual(['before', 'same', 'unplanned', null, null]);
    expect(conflict(1, 3)).toBeNull();
  });

  it('agrees with every link the team lanes draw', () => {
    const items = [feature(1, 'B1', 'B'), feature(2, 'A2'), feature(3, 'A1'), feature(4, 'Later'), feature(5, '', 'B')];
    const links: Array<[number, number]> = [
      [1, 2],
      [1, 3],
      [3, 1],
      [4, 1],
      [5, 2],
    ];
    const { snapshot, ctx } = contextOf(items, links, a, true);
    const drawn = buildLanes(snapshot, ctx.model, profile, ctx.asOf, false).links;
    const conflict = conflictFinder(ctx);
    expect(drawn).toHaveLength(links.length);
    expect(drawn.map((l) => conflict(l.pred.card.id, l.succ.card.id))).toEqual(drawn.map((l) => l.conflict));
    expect(drawn.map((l) => l.conflict)).toContain('same');
  });

  it('follows the board that is shown when two sprints overlap: columns without lanes, dates with them', () => {
    const items = [feature(1, 'A1'), feature(2, 'B1', 'B')];
    const both = [...a, ...b];
    expect(conflictFinder(contextOf(items, [[1, 2]], both, false).ctx)(1, 2)).toBeNull();
    expect(conflictFinder(contextOf(items, [[1, 2]], both, true).ctx)(1, 2)).toBe('same');
  });
});
