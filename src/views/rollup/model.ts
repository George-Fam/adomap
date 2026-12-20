import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { columnIndex, mapColumns, type MapColumn } from '../../domain/mapModel';
import { day, lastDay, MIN_SPRINTS } from '../../domain/pace/forecast';
import { futureSprints } from '../../domain/pace/monteCarlo';
import type { ForecastTeams } from '../../domain/pace/teamPace';
import { columnEnd, columnStart, isFinished, time } from '../../domain/sprints';
import { descendantsIn, isBlocked, isDependencyItem, isDone, isLate, tally, type Tally } from '../../domain/workspace';

/** Every descendant of `id`, tolerant of loops, in rank order. */
export function descendantsOf(id: number, kids: ReadonlyMap<number, WorkItem[]>): WorkItem[] {
  return descendantsIn(id, kids).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.id - b.id);
}

/** Iteration path -> column index (first match); anything else is the trailing unplanned column. */
export function columnLookup(columns: readonly MapColumn[]): (iteration: string) => number {
  const idx = columnIndex(columns);
  const unplanned = columns.length - 1;
  return (iteration) => idx.get(iteration) ?? unplanned;
}

export interface Summary {
  tally: Tally;
  blocked: number;
  deps: number;
  late: number;
  /** Columns (not unplanned) of the first and last open work; null when none. */
  first: number | null;
  last: number | null;
  unplanned: boolean;
}

/** `work` drives progress and the sprint span; `subtree` drives the badges. */
export function summarize(
  work: readonly WorkItem[],
  subtree: readonly WorkItem[],
  profile: Profile,
  asOf: string,
  columnOf: (iteration: string) => number,
  unplannedIdx: number,
): Summary {
  let blocked = 0;
  let deps = 0;
  let late = 0;
  for (const it of subtree) {
    if (isDone(it)) continue;
    if (isBlocked(it, profile)) blocked += 1;
    if (isDependencyItem(it, profile)) deps += 1;
    if (isLate(it, asOf)) late += 1;
  }
  let first: number | null = null;
  let last: number | null = null;
  let unplanned = false;
  for (const it of work) {
    if (isDone(it)) continue;
    const c = columnOf(it.iteration);
    if (c === unplannedIdx) unplanned = true;
    else {
      first = first === null ? c : Math.min(first, c);
      last = last === null ? c : Math.max(last, c);
    }
  }
  return { tally: tally(work), blocked, deps, late, first, last, unplanned };
}

export interface Forecast {
  perSprint: number;
  unit: 'pts' | 'items';
  remaining: number;
  sprints: number;
}

/** Average closed per completed sprint (its finish day is over) against what remains. Null when not computable. */
export function forecast(work: readonly WorkItem[], columns: readonly MapColumn[], asOf: string): Forecast | null {
  const counted = work.filter((w) => w.state_category !== 'removed');
  const usePoints = counted.some((w) => (w.points ?? 0) > 0);
  const pace = paceOf(counted, columns, asOf, usePoints, false);
  if (pace.finished === 0 || pace.perSprint <= 0 || pace.remaining <= 0) return null;
  const { perSprint, remaining } = pace;
  return { perSprint, unit: usePoints ? 'pts' : 'items', remaining, sprints: Math.ceil(remaining / perSprint) };
}

/**
 * Closed per completed sprint of `columns` (0 without one: `finished` says) and what remains, of
 * `counted` (removed left out). `dated`: only the sprints with both dates count (a team's history).
 */
function paceOf(
  counted: readonly WorkItem[],
  columns: readonly MapColumn[],
  asOf: string,
  usePoints: boolean,
  dated: boolean,
): { perSprint: number; remaining: number; finished: number } {
  const sprints = columns.filter(
    (c) => c.path !== null && isFinished(c, asOf) && (!dated || (columnStart(c) !== null && columnEnd(c) !== null)),
  );
  const weight = (w: WorkItem): number => (usePoints ? (w.points ?? 0) : 1);
  const remaining = counted.filter((w) => !isDone(w)).reduce((s, w) => s + weight(w), 0);
  if (sprints.length === 0) return { perSprint: 0, remaining, finished: 0 };
  const bounds = sprints.map((s) => ({
    start: columnStart(s) ?? -Infinity,
    end: columnEnd(s) as number,
  }));
  let closed = 0;
  for (const w of counted) {
    if (w.state_category !== 'completed' || !w.closed) continue;
    const t = Date.parse(w.closed);
    if (Number.isNaN(t)) continue;
    if (bounds.some((b) => t >= b.start && t < b.end)) closed += weight(w);
  }
  return { perSprint: closed / sprints.length, remaining, finished: sprints.length };
}

/** One team's part of a whole-project rollup forecast (`teamsForecast`). */
export interface TeamPart {
  team: string;
  remaining: number;
  perSprint: number;
  sprints: number;
  /** The first instant after the last of those sprints (ms), its own sprints then its usual length. */
  end: number;
  /** Past its last planned sprint. */
  extrapolated: boolean;
}

/** The rollup forecast of the whole project at each team's own pace. */
export interface TeamsForecast {
  unit: 'pts' | 'items';
  remaining: number;
  /** When the last team is done: the latest `TeamPart.end`. */
  end: number;
  extrapolated: boolean;
  /** The teams with work left, the default team first. */
  parts: TeamPart[];
  /** Teams with work left but too little history, counted at the default team's pace, and why. */
  moved: { team: string; remaining: number; why: string }[];
  /** The default team. */
  fallback: string;
}

/**
 * `forecast` for the whole project with its teams (`ForecastTeams`): each item counts for the team
 * that owns it, each team's average over its own finished sprints, and the work is done when the
 * last team is (its sprints: `futureSprints`). A team with fewer than `MIN_SPRINTS` finished sprints
 * with dates, or nothing closed in them, counts at the default team's pace. Null when not computable
 * (the default team's pace unknown, or nothing left).
 */
export function teamsForecast(work: readonly WorkItem[], teams: ForecastTeams, asOf: string): TeamsForecast | null {
  const counted = work.filter((w) => w.state_category !== 'removed');
  const usePoints = counted.some((w) => (w.points ?? 0) > 0);
  const before = (id: number): string => teams.owner.get(id) ?? teams.fallback;
  const columnsOf = new Map(teams.teams.map((t) => [t.team, mapColumns([...t.iterations])]));
  const able = new Set([teams.fallback]);
  const moved: TeamsForecast['moved'] = [];
  for (const t of teams.teams) {
    if (t.team === teams.fallback) continue;
    const own = counted.filter((w) => before(w.id) === t.team);
    if (own.length === 0) continue;
    const pace = paceOf(own, columnsOf.get(t.team) ?? [], asOf, usePoints, true);
    const n = pace.finished;
    const why =
      n < MIN_SPRINTS
        ? `${n} finished sprint${n === 1 ? '' : 's'} with dates`
        : pace.perSprint > 0
          ? null
          : `nothing closed in its ${n} finished sprints`;
    if (why === null) able.add(t.team);
    else if (pace.remaining > 0) moved.push({ team: t.team, remaining: pace.remaining, why });
  }
  const owner = (id: number): string => (able.has(before(id)) ? before(id) : teams.fallback);
  const parts: TeamPart[] = [];
  for (const t of teams.teams) {
    if (!able.has(t.team)) continue;
    const columns = columnsOf.get(t.team) ?? [];
    const pace = paceOf(
      counted.filter((w) => owner(w.id) === t.team),
      columns,
      asOf,
      usePoints,
      false,
    );
    if (pace.remaining <= 0) continue;
    // The default team's pace unknown: no forecast.
    if (pace.perSprint <= 0) return null;
    const sprints = Math.ceil(pace.remaining / pace.perSprint);
    const last = futureSprints(columns, asOf, sprints).sprints[sprints - 1];
    if (!last) return null;
    parts.push({
      team: t.team,
      remaining: pace.remaining,
      perSprint: pace.perSprint,
      sprints,
      end: last.end,
      extrapolated: last.extrapolated,
    });
  }
  if (parts.length === 0) return null;
  parts.sort((a, b) => Number(b.team === teams.fallback) - Number(a.team === teams.fallback));
  const latest = parts.reduce((a, b) => (b.end > a.end ? b : a));
  return {
    unit: usePoints ? 'pts' : 'items',
    remaining: parts.reduce((s, p) => s + p.remaining, 0),
    end: latest.end,
    extrapolated: latest.extrapolated,
    parts,
    moved,
    fallback: teams.fallback,
  };
}

/** The rollup's line for `teamsForecast`: when the last team is done, and each team's part. */
export function teamsForecastText(f: TeamsForecast, asOf: string): string {
  const n = (v: number): string => String(Math.round(v * 10) / 10);
  const by = day(lastDay(f.end), time(asOf) ?? f.end);
  const sprints = (k: number): string => `${k} sprint${k === 1 ? '' : 's'}`;
  const moved = f.moved.map((m) => `; ${m.team} counts at ${f.fallback}'s pace: ${m.why}`).join('');
  const one = f.parts.length === 1 ? f.parts[0] : undefined;
  if (one) {
    return (
      `≈ ${one.sprints} ${one.team} sprint${one.sprints === 1 ? '' : 's'} left, done by ${by} ` +
      `(${n(f.remaining)} ${f.unit} remaining, avg ${n(one.perSprint)} ${f.unit}/sprint${moved})`
    );
  }
  const parts = f.parts.map((p) => `${p.team}: ${sprints(p.sprints)} at ${n(p.perSprint)} ${f.unit}/sprint`).join('; ');
  return `≈ done by ${by}, each team at its own pace (${n(f.remaining)} ${f.unit} remaining. ${parts}${moved})`;
}
