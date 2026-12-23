import type { Iteration } from '../api/generated/Iteration';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import { workItem } from './workItem';

const DAY = 86_400_000;
export const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
const startOf = (k: number): number => Date.parse('2026-01-05T00:00:00Z') + (k - 1) * 14 * DAY;
export const sprints = (prefix: string, n: number): Iteration[] =>
  Array.from({ length: n }, (_, i) => ({
    path: `P\\${prefix}${i + 1}`,
    name: `${prefix}${i + 1}`,
    start: iso(startOf(i + 1)),
    finish: iso(startOf(i + 1) + 11 * DAY),
  }));

export const profile = {
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
    { name: 'Tasks', types: ['Task'] },
  ],
  hidden_types: [],
  hidden_states: [],
  blocked_states: [],
  dependency_types: [],
  fields: { points: 'Points' },
} as unknown as Profile;

let id = 0;
export const done = (iteration: string, n: number, pointed: number): WorkItem[] =>
  Array.from({ length: n }, (_, i) =>
    workItem(++id, {
      item_type: 'Story',
      iteration,
      points: i < pointed ? 3 : null,
      state: 'Closed',
      state_category: 'completed',
      closed: null,
    }),
  );
export const open = (n: number, points: number | null): WorkItem[] =>
  Array.from({ length: n }, () => workItem(++id, { item_type: 'Story', points }));
export const snapshot = (items: WorkItem[], o: Partial<Snapshot> = {}): Snapshot => ({
  items,
  dependencies: [],
  iterations: sprints('S', 8),
  warnings: [],
  calendar: null,
  teams: [{ project: 'P', team: 'Alpha', iterations: [] }],
  outside_dependencies: [],
  default_team: null,
  forecast_teams: [],
  ...o,
});
export const after = (k: number): string => iso(startOf(k + 1) + DAY);
export const project = (beta: WorkItem[], alpha: WorkItem[]): Snapshot =>
  snapshot([...alpha, ...beta], {
    teams: [],
    default_team: 'Alpha',
    forecast_teams: [
      { team: 'Alpha', iterations: sprints('S', 8), members: null },
      { team: 'Beta', iterations: sprints('B', 8), members: beta.map((it) => it.id) },
    ],
  });
