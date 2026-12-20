/**
 * Scope change on the sprint burndown (Pace panel, #104): the sprint's total story points at each
 * point of the burndown's axis, and what changed it since the point before. No DOM.
 *
 * The total counts every card of the sprint that `visible` shows, completed or not, removed cards
 * left out (as the burndown and the cumulative flow do). It moves for three reasons, kept apart:
 * - added: a card joined the sprint (moved in, or created in it), with the points it has then;
 * - removed: a card left it (moved out of the sprint, or set to a removed state), with the points it
 *   had before;
 * - re-estimated: a card in the sprint at both points whose points changed, by the difference (a
 *   card estimated down is not "removed": its work is still in the sprint).
 * So `total(x) = total(x - 1) + added - removed + reestimated`.
 */
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import { canonical, type BurndownPoint } from './burndown';

/** A card that changed the scope. */
export interface ScopeCard {
  id: number;
  title: string;
  /** Added: its points then; removed: its points before; re-estimated: the change (+ or −). */
  points: number;
  /** Removed only: it left the sprint (`moved`), or went to a removed state (`removed`). */
  why?: 'moved' | 'removed';
}

/** The scope at a point of the burndown (same `x`). */
export interface ScopePoint {
  x: number;
  /** Total story points of the sprint's cards; null while the point is not reached. */
  total: number | null;
  /** Since the point before; empty at the start and while either point is not reached. */
  added: ScopeCard[];
  removed: ScopeCard[];
  reestimated: ScopeCard[];
}

/** Points added and removed (both positive), and re-estimated (signed), at a point. */
export function scopeSums(p: ScopePoint): { added: number; removed: number; reestimated: number } {
  const sum = (list: readonly ScopeCard[]): number => list.reduce((a, c) => a + c.points, 0);
  return { added: sum(p.added), removed: sum(p.removed), reestimated: sum(p.reestimated) };
}

/** Whether the scope changed at a point: points added, removed or re-estimated. */
export function scopeChanged(p: ScopePoint): boolean {
  return p.added.length > 0 || p.removed.length > 0 || p.reestimated.length > 0;
}

/** The cards a snapshot counts in the scope: shown by `visible`, not removed. */
function counted(snap: HistorySnapshot, visible: (id: number) => boolean): Map<number, HistoryItem> {
  const out = new Map<number, HistoryItem>();
  for (const it of snap.items) if (it.state_category !== 'removed' && visible(it.id)) out.set(it.id, it);
  return out;
}

/** What changed the scope from `prev` to `now`. Cards without points (0 before and after) change nothing. */
export function scopeChanges(
  prev: HistorySnapshot,
  now: HistorySnapshot,
  visible: (id: number) => boolean,
): Pick<ScopePoint, 'added' | 'removed' | 'reestimated'> {
  const before = counted(prev, visible);
  const after = counted(now, visible);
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

/**
 * The scope at each of the burndown's `points` (from `burndownSeries` on the same snapshots): the
 * point of the day still running ("so far") shows the snapshot as of now, as the burndown does.
 */
export function scopeSeries(
  plan: { bounds: readonly Date[]; nowInstant: string },
  snaps: readonly HistorySnapshot[],
  visible: (id: number) => boolean,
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
    const total = snap ? [...counted(snap, visible).values()].reduce((a, it) => a + (it.points ?? 0), 0) : null;
    const change =
      k > 0 && prev && snap ? scopeChanges(prev, snap, visible) : { added: [], removed: [], reestimated: [] };
    prev = snap;
    return { x: p.x, total, ...change };
  });
}

/** What changed the scope over `points`, summed: points added, removed and re-estimated (signed). */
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

/** A change as text: "+5 added, −2 removed, re-estimated −3", leaving out what is 0; "no change" for none. */
export function scopeChangeText(d: { added: number; removed: number; reestimated: number }): string {
  const parts = [
    ...(d.added !== 0 ? [`+${one(d.added)} added`] : []),
    ...(d.removed !== 0 ? [`−${one(d.removed)} removed`] : []),
    ...(d.reestimated !== 0 ? [`re-estimated ${signed(d.reestimated)}`] : []),
  ];
  return parts.length > 0 ? parts.join(', ') : 'no change';
}

/** A signed number of points, with a true minus sign ("+2", "−3"). */
export const signedPoints = signed;

/**
 * The scope in one sentence, from the start to the last reached point; null before it is reached.
 * "Scope: 14 pts at the start, 15 at the last point (+5 added, −2 removed, re-estimated −2)."
 */
export function scopeSentence(points: readonly ScopePoint[]): string | null {
  const reached = points.filter((p) => p.total !== null);
  const first = reached[0];
  const last = reached.at(-1);
  if (!first || !last || first.total === null || last.total === null) return null;
  if (reached.length < 2) return `Scope: ${one(first.total)} pts at the start.`;
  const t = scopeTotals(reached);
  const change = t.added === 0 && t.removed === 0 && t.reestimated === 0 ? 'unchanged' : scopeChangeText(t);
  return `Scope: ${one(first.total)} pts at the start, ${one(last.total)} at the last point (${change}).`;
}
