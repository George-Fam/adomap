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
