import { columnIndex, mapColumns, type MapColumn, type MapModel } from './mapModel';
import type { ForecastTeams } from './pace/teamPace';
import { DAY, columnEnd, columnStart } from './sprints';

// Sentinel path for the synthetic Later column; cannot collide with any Azure DevOps iteration path.
const LATER_PATH = '\u0000later';
const LATER_DAYS = 21;

export interface ColumnSpan {
  first: number;
  last: number;
}

export interface TeamAxis {
  team: string;
  model: MapModel;
  placeOn(columns: readonly MapColumn[]): (path: string) => ColumnSpan | undefined;
  timeOf(path: string): { start: number; end: number } | undefined;
}

interface Known {
  start: number | null;
  end: number | null;
}

const datesOf = (c: Pick<MapColumn, 'start' | 'finish'>): Known => {
  const start = columnStart(c);
  const end = columnEnd(c);
  return start !== null && end !== null && end > start ? { start, end } : { start: null, end: null };
};

export function defaultTeamAxis(model: MapModel, teams: ForecastTeams | undefined): TeamAxis | null {
  if (!teams) return null;
  const own = teams.teams.find((t) => t.team === teams.fallback)?.iterations ?? [];
  if (!own.some((it) => datesOf(it).start !== null)) return null;

  const known = new Map<string, Known>();
  const add = (path: string | null, c: Pick<MapColumn, 'start' | 'finish'>): void => {
    if (path !== null && !known.has(path)) known.set(path, datesOf(c));
  };
  for (const c of model.columns) add(c.path, c);
  for (const t of teams.teams) for (const it of t.iterations) add(it.path, it);

  const ownPaths = new Set(own.map((it) => it.path));
  const ownUndated = own.some((it) => datesOf(it).start === null);
  const otherUndated = [...known].some(([path, k]) => k.start === null && !ownPaths.has(path));
  const base = mapColumns(own);
  const columns =
    ownUndated || !otherUndated
      ? base
      : [...base.slice(0, -1), { path: LATER_PATH, name: 'Later', start: null, finish: null }, ...base.slice(-1)];

  const placeOn = (cols: readonly MapColumn[]): ((path: string) => ColumnSpan | undefined) => {
    const at = columnIndex(cols);
    const dated: Array<{ i: number; start: number; end: number }> = [];
    cols.forEach((c, i) => {
      const k = datesOf(c);
      if (k.start !== null && k.end !== null) dated.push({ i, start: k.start, end: k.end });
    });
    const later = cols.findIndex((c) => c.path !== null && datesOf(c).start === null);
    return (path) => {
      const i = at.get(path);
      if (i !== undefined) return { first: i, last: i };
      const k = known.get(path);
      if (!k) return undefined;
      if (k.start === null || k.end === null) return later >= 0 ? { first: later, last: later } : undefined;
      const { start, end } = k;
      const over = dated.filter((d) => d.start < end && start < d.end);
      if (over.length > 0) return { first: Math.min(...over.map((d) => d.i)), last: Math.max(...over.map((d) => d.i)) };
      let best: { i: number; gap: number } | null = null;
      for (const d of dated) {
        const gap = d.end <= start ? start - d.end : d.start - end;
        if (best === null || gap < best.gap) best = { i: d.i, gap };
      }
      return best ? { first: best.i, last: best.i } : undefined;
    };
  };

  const place = placeOn(columns);
  const unplanned = columns.length - 1;
  const groups = model.groups.map((g) => {
    const cells: MapModel['groups'][number]['cells'] = columns.map(() => []);
    for (const card of g.cells.flat()) cells[place(card.iteration)?.first ?? unplanned]?.push(card);
    return { ...g, cells };
  });

  const ends = [...known.values()].flatMap((k) => (k.end === null ? [] : [k.end]));
  const laterStart = ends.length > 0 ? Math.max(...ends) : 0;
  const timeOf = (path: string): { start: number; end: number } | undefined => {
    const k = known.get(path) ?? (path === LATER_PATH ? { start: null, end: null } : undefined);
    if (!k) return undefined;
    if (k.start !== null && k.end !== null) return { start: k.start, end: k.end };
    return { start: laterStart, end: laterStart + LATER_DAYS * DAY };
  };

  return { team: teams.fallback, model: { ...model, columns, groups }, placeOn, timeOf };
}
