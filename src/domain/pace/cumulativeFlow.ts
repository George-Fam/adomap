/**
 * The cumulative flow's numbers (Pace panel): story points per state category at each day of the
 * sprint, from the same history snapshots and day axis as the burndown. No DOM.
 */
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { StateCategory } from '../../api/generated/StateCategory';
import { burndownPoints, canonical, type BurndownPoint } from './burndown';

/** The categories a flow chart stacks, bottom (finished) to top (not started). Removed cards count nowhere. */
export const FLOW_CATEGORIES = ['completed', 'resolved', 'in_progress', 'proposed'] as const;

export type FlowCategory = (typeof FLOW_CATEGORIES)[number];

/** Points per category. */
export type Flow = Record<FlowCategory, number>;

/** A point of the burndown's axis (same `x`, `label`, `day`, `off`, `folded`, `sofar`, `title`) with the flow at it. */
export interface FlowPoint extends Omit<BurndownPoint, 'remaining' | 'events' | 'ideal'> {
  /** Null while the boundary is not reached yet. */
  flow: Flow | null;
}

/** Points per category of a snapshot's cards that `visible` shows; removed cards are left out. */
export function flowOf(snap: HistorySnapshot, visible: (id: number) => boolean): Flow {
  const out: Flow = { completed: 0, resolved: 0, in_progress: 0, proposed: 0 };
  for (const it of snap.items) {
    const c: StateCategory = it.state_category;
    if (c === 'removed' || !visible(it.id)) continue;
    out[c] += it.points ?? 0;
  }
  return out;
}

/**
 * The flow at each point of the burndown's axis (`days` as for `burndownSeries`); the point of the
 * day still running shows the snapshot as of now.
 */
export function cumulativeFlowSeries(
  plan: { bounds: readonly Date[]; nowMs: number; nowInstant: string },
  snaps: readonly HistorySnapshot[],
  visible: (id: number) => boolean,
  days: { working: readonly boolean[]; only: boolean },
): FlowPoint[] {
  const bySnap = new Map(snaps.map((x) => [x.instant, x]));
  const axis = burndownPoints(
    plan.bounds,
    days.working,
    days.only,
    plan.nowMs,
    () => null,
    () => null,
  );
  return axis.map(({ remaining: _r, events: _e, ideal: _i, ...p }) => {
    const at = plan.bounds[p.boundary];
    const snap = p.sofar ? bySnap.get(plan.nowInstant) : at ? bySnap.get(canonical(at)) : undefined;
    return { ...p, flow: snap ? flowOf(snap, visible) : null };
  });
}

/** Points of a flow, all categories. */
export function flowTotal(f: Flow): number {
  return f.completed + f.resolved + f.in_progress + f.proposed;
}

/** Work in progress: points started and not finished (in progress, and resolved awaiting the last step). */
export function flowWip(f: Flow): number {
  return f.in_progress + f.resolved;
}
