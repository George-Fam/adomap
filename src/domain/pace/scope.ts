import { pointsWord } from './stats';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import { canonical, type BurndownPoint, type Counts } from './burndown';
import type { BurndownUnit } from './unit';

export interface ScopeCard {
  id: number;
  title: string;
  points: number;
  why?: 'moved' | 'removed';
}

export interface ScopePoint {
  x: number;
  total: number | null;
  added: ScopeCard[];
  removed: ScopeCard[];
  reestimated: ScopeCard[];
}

export function scopeSums(p: ScopePoint): { added: number; removed: number; reestimated: number } {
  const sum = (list: readonly ScopeCard[]): number => list.reduce((a, c) => a + c.points, 0);
  return { added: sum(p.added), removed: sum(p.removed), reestimated: sum(p.reestimated) };
}

export function scopeChanged(p: ScopePoint): boolean {
  return p.added.length > 0 || p.removed.length > 0 || p.reestimated.length > 0;
}

function counted(snap: HistorySnapshot, counts: Counts): Map<number, HistoryItem> {
  const out = new Map<number, HistoryItem>();
  for (const it of snap.items) if (it.state_category !== 'removed' && counts(it)) out.set(it.id, it);
  return out;
}

export function scopeChanges(
  prev: HistorySnapshot,
  now: HistorySnapshot,
  counts: Counts,
): Pick<ScopePoint, 'added' | 'removed' | 'reestimated'> {
  const before = counted(prev, counts);
  const after = counted(now, counts);
  const inNow = new Map(now.items.map((i) => [i.id, i]));
  const added: ScopeCard[] = [];
  const removed: ScopeCard[] = [];
  const reestimated: ScopeCard[] = [];
  for (const [id, it] of after) {
    const was = before.get(id);
    const pts = it.points ?? 0;
    if (!was) {
      if (pts !== 0) added.push({ id, title: it.title, points: pts });
    } else if (pts !== (was.points ?? 0)) {
      reestimated.push({ id, title: it.title, points: pts - (was.points ?? 0) });
    }
  }
  for (const [id, was] of before) {
    if (after.has(id) || (was.points ?? 0) === 0) continue;
    const why = inNow.has(id) ? 'removed' : 'moved';
    removed.push({ id, title: inNow.get(id)?.title ?? was.title, points: was.points ?? 0, why });
  }
  return { added, removed, reestimated };
}

// Match burndownSeries: use nowInstant for the running ("so far") day.
export function scopeSeries(
  plan: { bounds: readonly Date[]; nowInstant: string },
  snaps: readonly HistorySnapshot[],
  counts: Counts,
  points: readonly Pick<BurndownPoint, 'x' | 'boundary' | 'sofar'>[],
): ScopePoint[] {
  const bySnap = new Map(snaps.map((x) => [x.instant, x]));
  const snapOf = (p: Pick<BurndownPoint, 'boundary' | 'sofar'>): HistorySnapshot | undefined => {
    const at = plan.bounds[p.boundary];
    return p.sofar ? bySnap.get(plan.nowInstant) : at ? bySnap.get(canonical(at)) : undefined;
  };
  let prev: HistorySnapshot | undefined;
  return points.map((p, k) => {
    const snap = snapOf(p);
    const total = snap ? [...counted(snap, counts).values()].reduce((a, it) => a + (it.points ?? 0), 0) : null;
    const change =
      k > 0 && prev && snap ? scopeChanges(prev, snap, counts) : { added: [], removed: [], reestimated: [] };
    prev = snap;
    return { x: p.x, total, ...change };
  });
}

export function scopeTotals(points: readonly ScopePoint[]): { added: number; removed: number; reestimated: number } {
  const out = { added: 0, removed: 0, reestimated: 0 };
  for (const p of points) {
    const d = scopeSums(p);
    out.added += d.added;
    out.removed += d.removed;
    out.reestimated += d.reestimated;
  }
  return out;
}

const one = (n: number): string => String(Math.round(n * 10) / 10);
const signed = (n: number): string => (n > 0 ? `+${one(n)}` : n < 0 ? `−${one(-n)}` : '±0');

export function scopeChangeText(d: { added: number; removed: number; reestimated: number }): string {
  const parts = [
    ...(d.added !== 0 ? [`+${one(d.added)} added`] : []),
    ...(d.removed !== 0 ? [`−${one(d.removed)} removed`] : []),
    ...(d.reestimated !== 0 ? [`re-estimated ${signed(d.reestimated)}`] : []),
  ];
  return parts.length > 0 ? parts.join(', ') : 'no change';
}

export const signedPoints = signed;

export function scopeSentence(points: readonly ScopePoint[], unit: BurndownUnit = 'points'): string | null {
  const reached = points.filter((p) => p.total !== null);
  const first = reached[0];
  const last = reached.at(-1);
  if (!first || !last || first.total === null || last.total === null) return null;
  const noun = unit === 'points' ? pointsWord(first.total) : first.total === 1 ? 'item' : 'items';
  if (reached.length < 2) return `Scope: ${one(first.total)} ${noun} at the start.`;
  const t = scopeTotals(reached);
  const change = t.added === 0 && t.removed === 0 && t.reestimated === 0 ? 'unchanged' : scopeChangeText(t);
  return `Scope: ${one(first.total)} ${noun} at the start, ${one(last.total)} at the last point (${change}).`;
}
