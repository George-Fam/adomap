import type { HistoryResult } from '../api/generated/HistoryResult';
import type { Iteration } from '../api/generated/Iteration';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import { buildMap } from '../domain/mapModel';
import type { PaceInput } from '../domain/pace/input';
import { prng } from '../domain/pace/monteCarlo';
import { forecastTeams, snapshotTeam } from '../domain/pace/teamPace';
import { paceUnits } from '../domain/pace/teamUnit';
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
    { name: 'Stories', types: ['Story', 'Wait'] },
    { name: 'Tasks', types: ['Task'] },
  ],
  hidden_types: [],
  hidden_states: [],
  blocked_states: [],
  dependency_types: ['Wait'],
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
export const inputOf = (s: Snapshot, asOf: string): PaceInput => {
  const model = buildMap(s, profile, { groupLevel: 0, cardLevel: 1 });
  return {
    model,
    profile,
    asOf,
    calendar: null,
    sprint: 3,
    usePoints: true,
    visible: () => true,
    teams: forecastTeams(s) ?? undefined,
    team: snapshotTeam(s),
    units: paceUnits(s, profile, asOf),
  } as unknown as PaceInput;
};
export const historyOf = (s: Snapshot, instants: string[]): HistoryResult => ({
  snapshots: instants.map((instant) => ({
    instant,
    past: true,
    items: s.items.map((it) => ({ ...it, blocked_flag: false })),
    predecessors: [],
    dependencies: [],
  })),
  future: [],
  warnings: [],
});
export interface Case {
  s: Snapshot;
  asOf: string;
  epic: number;
}

export function randomProject(seed: number): Case {
  const rand = prng(seed);
  // A generator of its own, so the projects are otherwise the same as without shared areas and dependencies.
  const share = prng(seed + 10_000);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;
  const items: WorkItem[] = [];
  let id = 0;
  const add = (o: Partial<WorkItem>): WorkItem => {
    const it = workItem(++id, o);
    items.push(it);
    return it;
  };
  const features = [1, 2, 3].map(() => add({ item_type: 'Feature' }).id);
  const names = ['Alpha', 'Beta', 'Gamma'].slice(0, 1 + Math.floor(rand() * 3));
  const finished = 3 + Math.floor(rand() * 4);
  const forecast_teams = names.map((team) => {
    const all = sprints(team, 8);
    const iterations = team === 'Alpha' ? all : all.slice(pick([0, 0, finished - 2, finished - 1]));
    const members: number[] = [];
    const chance = { done: pick([0, 0.5, 0.9, 1, 1]), open: pick([0, 0.5, 0.9, 1]) };
    const story = (o: Partial<WorkItem>, pointed: number): void => {
      const points = rand() < pointed ? pick([1, 2, 3, 5, 8]) : pick([null, null, 0]);
      const it = add({ item_type: 'Story', parent: pick([...features, null]), points, ...o });
      members.push(it.id);
      if (rand() < 0.2) members.push(add({ item_type: 'Task', parent: it.id, points: pick([null, 1, 2]) }).id);
    };
    const most = pick([1, 5, 9]);
    for (let k = 0; k < finished; k++) {
      const { path, start } = all[k] as (typeof all)[number];
      const closed = iso(Date.parse(start ?? '') + 2 * DAY);
      const n = Math.floor(rand() * (most + 1));
      for (let i = 0; i < n; i++) story({ iteration: path, state_category: 'completed', closed }, chance.done);
    }
    const open = Math.floor(rand() * 9);
    for (let i = 0; i < open; i++) story({}, chance.open);
    if (rand() < 0.3) story({ state_category: 'removed' }, 0.5);
    return { team, iterations, members };
  });
  // Some stories are external dependencies, which nobody estimates.
  for (const it of items)
    if (it.item_type === 'Story' && share() < 0.1) Object.assign(it, { item_type: 'Wait', points: null });
  const [first] = forecast_teams;
  const whole = names.length > 1;
  // Some work sits in an area two teams share, or in the area of a team whose sprint it is not in.
  if (whole)
    for (const it of items) {
      if (it.item_type === 'Feature' || it.item_type === 'Task' || share() > 0.25) continue;
      for (const t of forecast_teams.slice(1)) {
        const at = t.members.indexOf(it.id);
        const joins = share() < 0.6;
        if (joins && at < 0) t.members.push(it.id);
        if (!joins && at >= 0) t.members.splice(at, 1);
      }
    }
  const s = snapshot(items, {
    iterations: first?.iterations ?? [],
    teams: whole ? [] : [{ project: 'P', team: 'Alpha', iterations: [] }],
    default_team: whole ? 'Alpha' : null,
    forecast_teams: whole ? forecast_teams.map((t) => (t.team === 'Alpha' ? { ...t, members: null } : t)) : [],
  });
  return { s, asOf: after(finished), epic: pick(features) };
}
