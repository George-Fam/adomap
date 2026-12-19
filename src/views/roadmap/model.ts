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
 * Column holding the target date and the 0..1 position in it. Before the first dated column: its
 * start. After the last: its end. In a gap: the nearer edge. Null when no column has dates.
 */
export function targetPlace(iso: string, columns: readonly MapColumn[]): { column: number; frac: number } | null {
  const t = localDayStart(iso);
  if (t === null) return null;
  const dated: { i: number; s: number; end: number }[] = [];
  columns.forEach((c, i) => {
    const s = columnStart(c);
    const end = columnEnd(c);
    if (s !== null && end !== null) dated.push({ i, s, end });
  });
  dated.sort((a, b) => a.s - b.s);
  const first = dated[0];
  const last = dated[dated.length - 1];
  if (!first || !last) return null;
  if (t < first.s) return { column: first.i, frac: 0 };
  let prev = first;
  for (const c of dated) {
    if (t >= c.s && t < c.end) return { column: c.i, frac: c.end > c.s ? (t - c.s) / (c.end - c.s) : 0 };
    if (t >= c.end) prev = c;
    else if (t < c.s) return t - prev.end <= c.s - t ? { column: prev.i, frac: 1 } : { column: c.i, frac: 0 };
  }
  return { column: last.i, frac: 1 };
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
