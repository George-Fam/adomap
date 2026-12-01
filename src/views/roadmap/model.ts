import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import { isBlocked, isDependencyItem, isDone } from '../../domain/workspace';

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
    const s = c?.start ? Date.parse(c.start) : NaN;
    const f = c?.finish ? Date.parse(c.finish) : NaN;
    if (Number.isNaN(s) || Number.isNaN(f)) continue;
    // Finish dates are usually the start of the last day: count that day as inside.
    const end = f + 86_400_000;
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
  const columnOf = new Map<string, number>();
  columns.forEach((c, i) => {
    if (c.path !== null && !columnOf.has(c.path)) columnOf.set(c.path, i);
  });

  let first = Infinity;
  let last = -Infinity;
  let openUnplanned = 0;
  let count = 0;
  let done = 0;
  let points = 0;
  let donePoints = 0;
  let blocked = 0;
  let openDeps = 0;
  for (const it of [card, ...below]) {
    if (it.state_category === 'removed') continue;
    if (isBlocked(it, profile) && !isDone(it)) blocked += 1;
    if (it.id !== card.id && isDependencyItem(it, profile) && !isDone(it)) openDeps += 1;
  }
  for (const it of work) {
    if (it.state_category === 'removed') continue;
    const pts = it.points ?? 0;
    count += 1;
    points += pts;
    if (it.state_category === 'completed') {
      done += 1;
      donePoints += pts;
    }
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
    const late = Date.parse(card.target) < Date.parse(asOf) && !isDone(card);
    const place = targetPlace(card.target, columns);
    target = place
      ? { ...place, late }
      : Number.isNaN(Date.parse(card.target))
        ? null
        : { column: columns.length - 1, frac: 1, late };
  }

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

/** Current sprint: start <= asOf < finish. Past: finish < asOf. */
export function columnTiming(c: MapColumn, asOf: string): 'past' | 'current' | 'future' {
  const s = c.start ? Date.parse(c.start) : NaN;
  const f = c.finish ? Date.parse(c.finish) : NaN;
  const now = Date.parse(asOf);
  if (Number.isNaN(f) || Number.isNaN(now)) return 'future';
  if (!Number.isNaN(s) && s <= now && now < f) return 'current';
  return f <= now ? 'past' : 'future';
}
