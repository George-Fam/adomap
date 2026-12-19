import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { columnIndex, type MapColumn } from '../../domain/mapModel';
import { columnEnd, columnStart, isFinished } from '../../domain/sprints';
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
  const sprints = columns.filter((c) => c.path !== null && isFinished(c, asOf));
  if (sprints.length === 0) return null;
  const counted = work.filter((w) => w.state_category !== 'removed');
  const usePoints = counted.some((w) => (w.points ?? 0) > 0);
  const weight = (w: WorkItem): number => (usePoints ? (w.points ?? 0) : 1);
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
  const perSprint = closed / sprints.length;
  const remaining = counted.filter((w) => !isDone(w)).reduce((s, w) => s + weight(w), 0);
  if (perSprint <= 0 || remaining <= 0) return null;
  return { perSprint, unit: usePoints ? 'pts' : 'items', remaining, sprints: Math.ceil(remaining / perSprint) };
}
