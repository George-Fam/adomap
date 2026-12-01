import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import { isBlocked, isDependencyItem, isDone, tally, type Tally } from '../../domain/workspace';

const DAY = 86_400_000;

export function childrenMap(items: Iterable<WorkItem>): Map<number, WorkItem[]> {
  const kids = new Map<number, WorkItem[]>();
  for (const it of items) {
    if (it.parent === null) continue;
    const list = kids.get(it.parent);
    if (list) list.push(it);
    else kids.set(it.parent, [it]);
  }
  return kids;
}

/** Every descendant of `id`, tolerant of loops. */
export function descendantsOf(id: number, kids: Map<number, WorkItem[]>): WorkItem[] {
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
  return out.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.id - b.id);
}

/** Iteration path -> column index (first match); anything else is the trailing unplanned column. */
export function columnLookup(columns: readonly MapColumn[]): (iteration: string) => number {
  const idx = new Map<string, number>();
  columns.forEach((c, i) => {
    if (c.path !== null && !idx.has(c.path)) idx.set(c.path, i);
  });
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

export function isLate(it: WorkItem, asOf: string): boolean {
  if (!it.target || isDone(it)) return false;
  const t = Date.parse(it.target);
  const now = Date.parse(asOf);
  return !Number.isNaN(t) && !Number.isNaN(now) && t < now;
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

/** Average closed per completed sprint (finish <= asOf) against what remains. Null when not computable. */
export function forecast(work: readonly WorkItem[], columns: readonly MapColumn[], asOf: string): Forecast | null {
  const now = Date.parse(asOf);
  const sprints = columns.filter((c) => c.path !== null && c.finish !== null && Date.parse(c.finish) <= now);
  if (sprints.length === 0) return null;
  const counted = work.filter((w) => w.state_category !== 'removed');
  const usePoints = counted.some((w) => (w.points ?? 0) > 0);
  const weight = (w: WorkItem): number => (usePoints ? (w.points ?? 0) : 1);
  const bounds = sprints.map((s) => ({
    start: s.start ? Date.parse(s.start) : -Infinity,
    end: Date.parse(s.finish as string) + DAY,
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
