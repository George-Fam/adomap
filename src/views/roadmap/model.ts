import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { cardSpan, columnPlacer, type Placer } from '../../domain/cardSpan';
import type { MapColumn } from '../../domain/mapModel';
import type { Conflict, Planned, TimeSpan } from '../../domain/roadmapConflicts';
import {
  calendarDays,
  columnEnd,
  columnStart,
  currentIndex,
  hasDates,
  isFinished,
  localDayEnd,
  localDayStart,
} from '../../domain/sprints';
import type { TeamAxis, TimeOf } from '../../domain/teamAxis';
import { descendantsIn, isBlocked, isDependencyItem, isDone, tally } from '../../domain/workspace';

export interface RoadmapCard {
  span: { first: number; last: number } | null;
  openUnplanned: number;
  pct: number;
  count: number;
  done: number;
  points: number;
  donePoints: number;
  blocked: number;
  openDeps: number;
}

export interface TargetPlace {
  column: number;
  frac: number;
  // Past the last sprint with dates, where columns no longer show time.
  after: boolean;
}

export type TargetPlacer = (iso: string, at?: 'dayStart' | 'dayEnd') => TargetPlace | null;

// The column dates are read once for the whole board, not once per card.
export function targetPlacer(columns: readonly MapColumn[]): TargetPlacer {
  const dated = columns.flatMap((c, i) => {
    const [start, end] = [columnStart(c), columnEnd(c)];
    return start === null || end === null ? [] : [{ i, start, end }];
  });
  const last = dated.at(-1)?.i ?? 0;
  // Never plainly at the end of the last sprint, where it would look due now. An undated sprint such as Later takes
  // the mark; Unplanned does not, because the card can have a sprint: the mark then stands on the edge before it.
  const later = columns[last + 1]?.path != null;
  const beyond: TargetPlace = later
    ? { column: last + 1, frac: 0, after: true }
    : { column: last, frac: 1, after: true };
  return (iso, at = 'dayStart') => {
    const day = at === 'dayStart' ? localDayStart(iso) : localDayEnd(iso);
    if (day === null) return null;
    const t = at === 'dayStart' ? day : day - 1;
    let prev: { i: number; end: number } | null = null;
    let next: { i: number; start: number } | null = null;
    for (const { i, start, end } of dated) {
      if (t >= start && t < end) return { column: i, frac: (t - start) / (end - start), after: false };
      if (end <= t && (prev === null || end > prev.end)) prev = { i, end };
      if (start > t && (next === null || start < next.start)) next = { i, start };
    }
    if (prev && !next) return beyond;
    if (prev && next && t - prev.end <= next.start - t) return { column: prev.i, frac: 1, after: false };
    return next && { column: next.i, frac: 0, after: false };
  };
}

export function computeCard(
  card: WorkItem,
  kids: Map<number, WorkItem[]>,
  columns: readonly MapColumn[],
  profile: Profile,
  place: Placer = columnPlacer(columns),
): RoadmapCard {
  const below = descendantsIn(card.id, kids);
  const work = below.length > 0 ? below : [card];

  let openUnplanned = 0;
  let blocked = 0;
  let openDeps = 0;
  for (const it of [card, ...below]) {
    if (it.state_category === 'removed') continue;
    if (isBlocked(it, profile) && !isDone(it)) blocked += 1;
    if (it.id !== card.id && isDependencyItem(it, profile) && !isDone(it)) openDeps += 1;
  }
  for (const it of work) {
    if (it.state_category === 'removed') continue;
    if (place(it.iteration) === undefined && !isDone(it)) openUnplanned += 1;
  }

  const { count, done, points, donePoints } = tally(work);
  const pct = points > 0 ? donePoints / points : count > 0 ? done / count : 0;
  return {
    span: cardSpan(card, below, place),
    openUnplanned,
    pct,
    count,
    done,
    points,
    donePoints,
    blocked,
    openDeps,
  };
}

// On the default team's axis, another team's sprint can share a column without overlapping in
// time: the conflicts are judged by the sprints' dates, as between team lanes.
export function boardTime(axis: TeamAxis | null, columns: readonly MapColumn[]): TimeOf {
  if (axis) return axis.timeOf;
  const placeOf = columnPlacer(columns);
  return (path) => {
    const at = placeOf(path);
    if (!at) return undefined;
    return hasDates(columns[at.first] as MapColumn) ? { start: at.first, end: at.last + 1 } : null;
  };
}

// Keep all known sprints (dated and undated) in paths so undated work still counts as planned,
// while dated tracks only sprints with dates because undated sprints carry no time order.
export function plannedIn(card: WorkItem, kids: ReadonlyMap<number, WorkItem[]>, timeOf: TimeOf): Planned {
  const pathsOf = (items: readonly WorkItem[]): Set<string> =>
    new Set(items.map((it) => it.iteration).filter((path) => timeOf(path) !== undefined));
  let paths = pathsOf(descendantsIn(card.id, kids).filter((it) => it.state_category !== 'removed'));
  if (paths.size === 0) paths = pathsOf([card]);
  let dated: TimeSpan | null = null;
  for (const path of paths) {
    const s = timeOf(path);
    if (!s) continue;
    if (!dated) {
      dated = { from: s.start, lastFrom: s.start, to: s.end };
      continue;
    }
    const last: boolean = s.end > dated.to || (s.end === dated.to && s.start > dated.lastFrom);
    dated = {
      from: Math.min(dated.from, s.start),
      lastFrom: last ? s.start : dated.lastFrom,
      to: Math.max(dated.to, s.end),
    };
  }
  return { paths, dated };
}

// `columns` when `planned` counts in columns (boardTime without an axis), null when it holds real times.
export function conflictDays(
  { pred, succ }: Conflict,
  planned: ReadonlyMap<number, Planned>,
  columns: readonly MapColumn[] | null,
): number | null {
  const end = planned.get(pred)?.dated?.to;
  const start = planned.get(succ)?.dated?.from;
  if (end === undefined || start === undefined) return null;
  const from = columns ? columnStart(columns[start] as MapColumn) : start;
  const to = columns ? columnEnd(columns[end - 1] as MapColumn) : end;
  return from === null || to === null ? null : calendarDays(from, to - 1);
}

export function isUndated(columns: readonly MapColumn[]): boolean {
  return !columns.some(hasDates);
}

export type ColumnTiming = 'past' | 'current' | 'future';

export function columnTimings(columns: readonly MapColumn[], asOf: string): ColumnTiming[] {
  const current = currentIndex(columns, asOf);
  return columns.map((c, i) => (i === current ? 'current' : isFinished(c, asOf) ? 'past' : 'future'));
}
