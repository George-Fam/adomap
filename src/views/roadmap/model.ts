import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { columnIndex, type MapColumn } from '../../domain/mapModel';
import { columnEnd, columnStart, currentIndex, isFinished, localDayStart } from '../../domain/sprints';
import { descendantsIn, isBlocked, isDependencyItem, isDone, isLate, tally } from '../../domain/workspace';

export interface RoadmapCard {
  /** First and last column of the work, or null when nothing is planned. */
  span: { first: number; last: number } | null;
  /** Open work with no iteration (hatch segment in the Unplanned column). */
  openUnplanned: number;
  pct: number;
  count: number;
  done: number;
  points: number;
  donePoints: number;
  blocked: number;
  openDeps: number;
  /** Column holding the target and the 0..1 position inside it; null when there is no target. */
  target: { column: number; frac: number; late: boolean } | null;
}

/**
 * Column holding the target date and the 0..1 position in it; the first in column order wins when
 * several hold it. Outside every column: before all, the earliest start; after all, the latest
 * end; in a gap, the nearer of the latest end before it and the earliest start after it. Null
 * when no column has dates.
 */
export function targetPlace(iso: string, columns: readonly MapColumn[]): { column: number; frac: number } | null {
  const t = localDayStart(iso);
  if (t === null) return null;
  let prev: { i: number; end: number } | null = null;
  let next: { i: number; s: number } | null = null;
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i];
    const s = c ? columnStart(c) : null;
    const end = c ? columnEnd(c) : null;
    if (s === null || end === null) continue;
    if (t >= s && t < end) return { column: i, frac: end > s ? (t - s) / (end - s) : 0 };
    if (end <= t && (prev === null || end > prev.end)) prev = { i, end };
    if (s > t && (next === null || s < next.s)) next = { i, s };
  }
  if (prev && next) return t - prev.end <= next.s - t ? { column: prev.i, frac: 1 } : { column: next.i, frac: 0 };
  if (prev) return { column: prev.i, frac: 1 };
  if (next) return { column: next.i, frac: 0 };
  return null;
}

export function computeCard(
  card: WorkItem,
  kids: Map<number, WorkItem[]>,
  columns: readonly MapColumn[],
  profile: Profile,
  asOf: string,
): RoadmapCard {
  const below = descendantsIn(card.id, kids);
  const work = below.length > 0 ? below : [card];
  const columnOf = columnIndex(columns);

  let first = Infinity;
  let last = -Infinity;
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
    const col = columnOf.get(it.iteration);
    if (col === undefined) {
      if (!isDone(it)) openUnplanned += 1;
    } else {
      first = Math.min(first, col);
      last = Math.max(last, col);
    }
  }
  if (first === Infinity) {
    const own = columnOf.get(card.iteration);
    if (own !== undefined) {
      first = own;
      last = own;
    }
  }

  let target: RoadmapCard['target'] = null;
  if (card.target) {
    const late = isLate(card, asOf);
    const place = targetPlace(card.target, columns);
    target = place
      ? { ...place, late }
      : localDayStart(card.target) === null
        ? null
        : { column: columns.length - 1, frac: 1, late };
  }

  const { count, done, points, donePoints } = tally(work);
  const pct = points > 0 ? donePoints / points : count > 0 ? done / count : 0;
  return {
    span: first === Infinity ? null : { first, last },
    openUnplanned,
    pct,
    count,
    done,
    points,
    donePoints,
    blocked,
    openDeps,
    target,
  };
}

/** Current sprint: see currentIndex. Past: that day is over. */
export function columnTiming(columns: readonly MapColumn[], i: number, asOf: string): 'past' | 'current' | 'future' {
  if (currentIndex(columns, asOf) === i) return 'current';
  return isFinished(columns[i] as MapColumn, asOf) ? 'past' : 'future';
}
