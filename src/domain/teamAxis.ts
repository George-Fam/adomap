/**
 * The whole project's sprint axis for the plain Roadmap and the Map: the project's teams keep
 * different sprints, and side by side they would mix (one team's Sprint 3 next to another's
 * Platform 2). The columns are the default team's sprints; an item of another team's sprint is
 * placed by that sprint's dates. No DOM.
 */
import { columnIndex, mapColumns, type MapColumn, type MapModel } from './mapModel';
import type { ForecastTeams } from './pace/teamPace';
import { columnEnd, columnStart } from './sprints';

/** Path of the Later column added when the default team has no sprint without dates. Never an iteration's. */
const LATER_PATH = '\u0000later';
const DAY = 86_400_000;
/** The width of the Later column on the date axis (planning conflicts), in days. */
const LATER_DAYS = 21;

/** First and last column of an iteration on the axis. */
export interface ColumnSpan {
  first: number;
  last: number;
}

export interface TeamAxis {
  /** The default team, whose sprints are the columns. */
  team: string;
  /** The model on the default team's sprints (then Later when needed, then Unplanned); each card in its first column. */
  model: MapModel;
  /** Where `path` sits on `columns` (the model's, or a subset of them); undefined: Unplanned. */
  placeOn(columns: readonly MapColumn[]): (path: string) => ColumnSpan | undefined;
  /**
   * The dates of `path`, as instants (`end` the first instant after it), for the planning
   * conflicts: an iteration without dates gets a stretch after every dated one. Undefined for an
   * unknown path (no iteration).
   */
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

/**
 * `model` on the default team's sprints (`teams.fallback`), for the whole project. Null when
 * there are no forecast teams (a team's snapshot, or one cached without them) or the default team
 * has no sprint with dates: then the columns stay the snapshot's iterations.
 */
export function defaultTeamAxis(model: MapModel, teams: ForecastTeams | undefined): TeamAxis | null {
  if (!teams) return null;
  const own = teams.teams.find((t) => t.team === teams.fallback)?.iterations ?? [];
  if (!own.some((it) => datesOf(it).start !== null)) return null;

  // Every iteration the snapshot knows, by path: the project's (the model's columns) and each team's.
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
      // Outside every sprint: the nearest one, by dates.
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
