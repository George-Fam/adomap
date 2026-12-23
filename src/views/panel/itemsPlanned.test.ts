import { describe, expect, it, vi } from 'vitest';
import type { Iteration } from '../../api/generated/Iteration';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { viewContext } from '../context';
import { itemsPlannedFinder } from './itemsPlanned';

vi.stubEnv('TZ', 'UTC');

const profile = {
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  hidden_types: [],
  hidden_states: [],
  blocked_states: [],
  dependency_types: [],
  fields: { points: null },
} as unknown as Profile;

const sprint = (path: string, start: string, finish: string): Iteration => ({
  path,
  name: path.split('\\').pop() ?? path,
  start: `${start}T00:00:00Z`,
  finish: `${finish}T00:00:00Z`,
});
const a = [sprint('P\\A1', '2026-01-05', '2026-01-16'), sprint('P\\A2', '2026-01-19', '2026-01-30')];
const b = [sprint('P\\B1', '2026-02-02', '2026-02-13'), sprint('P\\B2', '2026-02-16', '2026-02-27')];

const feature = (id: number, iteration: string, team: string): WorkItem =>
  workItem(id, { item_type: 'Feature', iteration, teams: [team] });
const story = (id: number, parent: number, iteration: string, team: string): WorkItem =>
  workItem(id, { item_type: 'Story', parent, iteration, teams: [team] });

function finderOf(items: WorkItem[], wholeProject: boolean) {
  const snapshot = {
    items,
    dependencies: [],
    iterations: a,
    warnings: [],
    calendar: null,
    teams: [
      { project: 'P', team: 'A', iterations: a },
      { project: 'P', team: 'B', iterations: b },
    ],
    outside_dependencies: [],
    default_team: null,
    forecast_teams: [],
  } as Snapshot;
  const ctx = {
    ...viewContext(snapshot, profile, 0, { groupLevel: 0, cardLevel: 0 }, true),
    lanes: { snapshot, wholeProject },
  };
  return itemsPlannedFinder(ctx);
}

describe.each([false, true])('itemsPlannedFinder with team lanes (whole project: %s)', (whole) => {
  const items = [
    feature(10, 'P', 'B'),
    story(20, 10, 'P\\B1', 'B'),
    story(21, 10, 'P\\B2', 'B'),
    feature(11, 'P\\B1', 'B'),
    story(22, 11, 'P\\A2', 'A'),
    feature(12, 'P', 'A'),
    story(23, 12, 'P\\A1', 'A'),
    feature(13, 'P', 'B'),
    story(24, 13, 'P\\A1', 'A'),
    story(25, 13, 'P\\B1', 'B'),
  ];
  const find = finderOf(items, whole);
  const of = (id: number) => find(items.find((i) => i.id === id) as WorkItem);

  it('names the sprints the earliest and the latest planned items are in', () => {
    expect(of(10)).toMatchObject({ first: { name: 'B1' }, last: { name: 'B2' } });
    expect(of(12)).toMatchObject({ first: { name: 'A1' }, last: { name: 'A1' } });
  });

  it("starts at an earlier sprint of another team than the owning team's own", () => {
    expect(of(13)).toMatchObject({ first: { name: 'A1' }, last: { name: 'B1' } });
  });

  it("gives nothing for an item with a sprint of its own in another team's sprints", () => {
    expect(of(11)).toBeNull();
  });
});

describe('itemsPlannedFinder with the same sprint name in two teams', () => {
  it('shows the path so the two can be told apart', () => {
    const x = sprint('P\\TeamA\\Sprint 1', '2026-01-05', '2026-01-16');
    const y = sprint('P\\TeamB\\Sprint 1', '2026-02-02', '2026-02-13');
    const items = [
      feature(30, 'P', 'A'),
      story(31, 30, 'P\\TeamA\\Sprint 1', 'A'),
      story(32, 30, 'P\\TeamB\\Sprint 1', 'B'),
    ];
    const snapshot = {
      items,
      dependencies: [],
      iterations: [x],
      warnings: [],
      calendar: null,
      teams: [
        { project: 'P', team: 'A', iterations: [x] },
        { project: 'P', team: 'B', iterations: [y] },
      ],
      outside_dependencies: [],
      default_team: null,
      forecast_teams: [],
    } as Snapshot;
    const ctx = {
      ...viewContext(snapshot, profile, 0, { groupLevel: 0, cardLevel: 0 }, true),
      lanes: { snapshot, wholeProject: false },
    };
    expect(itemsPlannedFinder(ctx)(items[0] as WorkItem)).toMatchObject({
      first: { name: 'TeamA\\Sprint 1' },
      last: { name: 'TeamB\\Sprint 1' },
    });
  });
});
