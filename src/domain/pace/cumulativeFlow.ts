import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { StateCategory } from '../../api/generated/StateCategory';
import { burndownPoints, canonical, type BurndownPoint, type Counts } from './burndown';

// Stacking order from bottom (finished) to top (not started); removed items are excluded.
export const FLOW_CATEGORIES = ['completed', 'resolved', 'in_progress', 'proposed'] as const;

export type FlowCategory = (typeof FLOW_CATEGORIES)[number];

export type Flow = Record<FlowCategory, number>;

export interface FlowPoint extends Omit<BurndownPoint, 'remaining' | 'events' | 'ideal'> {
  flow: Flow | null;
}

export function flowOf(snap: HistorySnapshot, counts: Counts): Flow {
  const out: Flow = { completed: 0, resolved: 0, in_progress: 0, proposed: 0 };
  for (const it of snap.items) {
    const c: StateCategory = it.state_category;
    if (c === 'removed' || !counts(it)) continue;
    out[c] += it.points ?? 0;
  }
  return out;
}

export function cumulativeFlowSeries(
  plan: { bounds: readonly Date[]; nowMs: number; nowInstant: string },
  snaps: readonly HistorySnapshot[],
  counts: Counts,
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
    return { ...p, flow: snap ? flowOf(snap, counts) : null };
  });
}

export function flowTotal(f: Flow): number {
  return f.completed + f.resolved + f.in_progress + f.proposed;
}

export function flowWip(f: Flow): number {
  return f.in_progress + f.resolved;
}
