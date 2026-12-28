import { mapColumns, type MapColumn, type MapModel } from './mapModel';
import type { ForecastTeams } from './pace/teamPace';
import { sprintIndices } from './sprintReview';
import { columnStart, currentIndex, hasDates, time } from './sprints';
import { isDone } from './workspace';

export interface SprintSource {
  model: Pick<MapModel, 'columns' | 'groups'>;
  asOf: string;
  forecastTeams?: ForecastTeams;
}

export type TeamSprints = (id: number) => readonly MapColumn[];

// The sprints an item is judged by: those of its own team. A team without dated sprints follows the default team.
export function teamSprints({ model, forecastTeams: ft }: SprintSource): TeamSprints {
  if (!ft) return () => model.columns;
  const dated = new Map(
    ft.teams.map((t) => [t.team, mapColumns(t.iterations)] as const).filter(([, columns]) => columns.some(hasDates)),
  );
  const main = dated.get(ft.fallback) ?? model.columns;
  return (id) => dated.get(ft.owner.get(id) ?? ft.fallback) ?? main;
}

// The paths of the sprints running now, one for each team.
export function currentPaths({ model, asOf, forecastTeams: ft }: SprintSource): Set<string> {
  const lists = ft ? ft.teams.map((t) => mapColumns(t.iterations)) : [model.columns];
  return new Set(lists.flatMap((columns) => columns[currentIndex(columns, asOf)]?.path ?? []));
}

// The one sprint a page or tool shows first: the current one, else the last one started. For a whole project it is
// the default team's. Without any dates it is the first sprint with open work.
export function shownSprint(
  { model, asOf, forecastTeams: ft }: SprintSource,
  visible: (id: number) => boolean = () => true,
): number | null {
  const { columns, groups } = model;
  const main = new Set(ft?.teams.find((t) => t.team === ft.fallback)?.iterations.map((it) => it.path));
  const all = sprintIndices(columns);
  const at = (i: number): MapColumn => columns[i] as MapColumn;
  const own = all.filter((i) => main.has(at(i).path ?? '') && hasDates(at(i)));
  const list = own.length > 0 ? own : all;
  const running = currentIndex(list.map(at), asOf);
  if (running >= 0) return list[running] ?? null;
  const now = time(asOf);
  if (columns.some(hasDates) && now !== null) {
    const startOf = (i: number): number => columnStart(at(i)) ?? Infinity;
    const started = list.filter((i) => startOf(i) <= now);
    return started.length > 0 ? started.reduce((a, b) => (startOf(b) >= startOf(a) ? b : a)) : (list[0] ?? null);
  }
  const open = (i: number): boolean =>
    groups.some((g) => (g.cells[i] ?? []).some((it) => visible(it.id) && !isDone(it)));
  return list.find(open) ?? list[0] ?? null;
}

export interface SprintSeries {
  // Whose work the sprint holds; empty when the data does not say.
  teams: string[];
  // Held by exactly the same teams, so the totals of the two sprints can be compared.
  alike: (index: number) => boolean;
  // In the row of sprints this one belongs to: that of the default team when it has the sprint.
  follows: (index: number) => boolean;
}

// A whole project lists the sprints of every team in one row, and teams can share a sprint, so a neighbour in that row
// can hold the work of other teams.
export function sprintSeries(
  { model, forecastTeams: ft, team }: SprintSource & { team?: string },
  sprint: number,
): SprintSeries {
  // A team without any work changes no total.
  const working = new Set(ft?.owner.values());
  const teams = (ft?.teams ?? [])
    .filter((t) => t.team === ft?.fallback || working.has(t.team))
    .map((t) => ({ team: t.team, paths: new Set(t.iterations.map((it) => it.path)) }));
  const holders = (i: number): string[] =>
    teams.filter((t) => t.paths.has(model.columns[i]?.path ?? '')).map((t) => t.team);
  const own = holders(sprint);
  const main = own.find((t) => t === ft?.fallback) ?? own[0];
  return {
    teams: ft ? own : team ? [team] : [],
    alike: (i) => holders(i).join('\n') === own.join('\n'),
    follows: (i) => (main === undefined ? holders(i).length === 0 : holders(i).includes(main)),
  };
}

// Only a sprint with dates can be the next one: an iteration without them is a list, not a plan.
export function nextSprint(columns: readonly MapColumn[], sprint: number, series: SprintSeries): number | null {
  const startOf = (i: number): number => {
    const c = columns[i];
    return c && hasDates(c) ? (columnStart(c) ?? Infinity) : Infinity;
  };
  const from = startOf(sprint);
  const later = sprintIndices(columns).filter((i) => series.follows(i) && startOf(i) > from && startOf(i) < Infinity);
  return later.length === 0 ? null : later.reduce((a, b) => (startOf(b) < startOf(a) ? b : a));
}
