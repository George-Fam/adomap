import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { columnIndex, type MapColumn } from '../../domain/mapModel';
import { columnEnd, currentIndex, isFinished, time } from '../../domain/sprints';
import { isBlocked, isDependencyItem, isDone, isLate, tally } from '../../domain/workspace';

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

export function childrenIndex(items: Iterable<WorkItem>): Map<number, WorkItem[]> {
  const kids = new Map<number, WorkItem[]>();
  for (const it of items) {
    if (it.parent === null) continue;
    const l = kids.get(it.parent);
    if (l) l.push(it);
    else kids.set(it.parent, [it]);
  }
  return kids;
}

function subtree(id: number, kids: Map<number, WorkItem[]>): WorkItem[] {
  const out: WorkItem[] = [];
  const seen = new Set<number>([id]);
  const stack = [...(kids.get(id) ?? [])];
  while (stack.length > 0) {
    const it = stack.pop() as WorkItem;
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    out.push(it);
    stack.push(...(kids.get(it.id) ?? []));
  }
  return out;
}

/** Column containing `iso` by dates and the position in it; null when no column has dates around it. */
export function targetPlace(iso: string, columns: readonly MapColumn[]): { column: number; frac: number } | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i];
    const s = c ? time(c.start) : null;
    const end = c ? columnEnd(c) : null;
    if (s === null || end === null) continue;
    if (t >= s && t < end) return { column: i, frac: end > s ? (t - s) / (end - s) : 0 };
  }
  return null;
}

export function computeCard(
  card: WorkItem,
  kids: Map<number, WorkItem[]>,
  columns: readonly MapColumn[],
  profile: Profile,
  asOf: string,
): RoadmapCard {
  const below = subtree(card.id, kids);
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
      : Number.isNaN(Date.parse(card.target))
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
