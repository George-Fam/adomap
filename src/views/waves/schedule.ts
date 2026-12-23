import type { WorkItem } from '../../api/generated/WorkItem';
import type { Edge } from './layout';

export type WaveCapUnit = 'none' | 'cards' | 'points';

export interface WaveCap {
  unit: WaveCapUnit;
  limit: number;
}

export interface ScheduleInput {
  waves: ReadonlyMap<number, number>;
  edges: readonly Edge[];
  items: ReadonlyMap<number, WorkItem>;
  isDone: (it: WorkItem) => boolean;
  history: boolean;
  counts?: (id: number) => boolean;
  cap: WaveCap;
}

export interface Schedule {
  waves: ReadonlyMap<number, number>;
  deferred: ReadonlyMap<number, number>;
  unestimatedCost: number | null;
  unestimated: number;
}

// Use the mean (not 0 or a fixed 1) so unestimated cards still consume capacity on the team's point scale.
export function unestimatedCost(points: readonly number[]): number {
  if (points.length === 0) return 1;
  return points.reduce((a, b) => a + b, 0) / points.length;
}

export function scheduleWaves(input: ScheduleInput): Schedule {
  const { waves, cap } = input;
  if (cap.unit === 'none' || !(cap.limit > 0)) {
    return { waves, deferred: new Map(), unestimatedCost: null, unestimated: 0 };
  }

  const item = (id: number): WorkItem | undefined => input.items.get(id);
  const isOpen = (id: number): boolean => {
    const it = item(id);
    return it !== undefined && !input.isDone(it);
  };

  // Only cards with a base wave: they form a DAG and all their predecessors have one too.
  const ids = [...waves.keys()];
  const preds = new Map<number, number[]>(ids.map((id) => [id, []]));
  const succs = new Map<number, number[]>(ids.map((id) => [id, []]));
  const seen = new Set<string>();
  for (const [p, s] of input.edges) {
    if (p === s || !waves.has(p) || !waves.has(s) || seen.has(`${p}>${s}`)) continue;
    // The open-work order ignores links to or from done cards, as buildMap does. The historical order keeps them.
    if (!input.history && !(isOpen(p) && isOpen(s))) continue;
    seen.add(`${p}>${s}`);
    preds.get(s)?.push(p);
    succs.get(p)?.push(s);
  }

  const counts = input.counts ?? (() => true);
  const competes = (id: number): boolean => isOpen(id) && counts(id);

  // Successors always have a later base wave, so iterating right-to-left computes longest open chain in one pass.
  const depth = new Map<number, number>();
  const byWaveDesc = [...ids].sort((a, b) => (waves.get(b) ?? 0) - (waves.get(a) ?? 0));
  for (const id of byWaveDesc) {
    let d = 0;
    for (const s of succs.get(id) ?? []) d = Math.max(d, (isOpen(s) ? 1 : 0) + (depth.get(s) ?? 0));
    depth.set(id, d);
  }

  let unestimated = 0;
  let missingCost: number | null = null;
  if (cap.unit === 'points') {
    const known: number[] = [];
    for (const id of ids) {
      if (!competes(id)) continue;
      const p = item(id)?.points;
      if (p === null || p === undefined) unestimated += 1;
      else known.push(Math.max(0, p));
    }
    missingCost = unestimatedCost(known);
  }
  const cost = (id: number): number => {
    if (cap.unit === 'cards') return 1;
    const p = item(id)?.points;
    return p === null || p === undefined ? (missingCost ?? 1) : Math.max(0, p);
  };

  const last = (v: number | null | undefined): number => v ?? Infinity;
  const order = (a: number, b: number): number => {
    const ia = item(a);
    const ib = item(b);
    // Infinity - Infinity is NaN, which is falsy: ties fall through to the next key.
    return (
      (depth.get(b) ?? 0) - (depth.get(a) ?? 0) ||
      last(ia?.priority) - last(ib?.priority) ||
      last(ia?.rank) - last(ib?.rank) ||
      a - b
    );
  };

  const placed = new Map<number, number>();
  const deferred = new Map<number, number>();
  const readyIn = (id: number): number => {
    let w = 0;
    for (const p of preds.get(id) ?? []) w = Math.max(w, (placed.get(p) ?? 0) + 1);
    return w;
  };
  const left = new Map<number, number>(ids.map((id) => [id, preds.get(id)?.length ?? 0]));
  let pool = ids.filter((id) => left.get(id) === 0);
  const release = (id: number, into: number[]): void => {
    for (const s of succs.get(id) ?? []) {
      const n = (left.get(s) ?? 0) - 1;
      left.set(s, n);
      if (n === 0) into.push(s);
    }
  };

  // Each wave places at least one card while any is left (the first open one always goes), so this ends.
  for (let wave = 0; pool.length > 0; wave += 1) {
    const next: number[] = [];
    const open: number[] = [];
    for (const id of pool) {
      if (competes(id)) open.push(id);
      else {
        placed.set(id, wave);
        release(id, next);
      }
    }
    open.sort(order);
    let used = 0;
    let taken = 0;
    for (const id of open) {
      const c = cost(id);
      if (taken === 0 || used + c <= cap.limit) {
        placed.set(id, wave);
        release(id, next);
        used += c;
        taken += 1;
        // An oversize card goes alone.
        if (used > cap.limit) break;
      }
    }
    pool = [...open.filter((id) => !placed.has(id)), ...next];
    for (const id of pool) {
      if (placed.has(id) || deferred.has(id)) continue;
      // Distinguish cards held back by the limit from cards newly released for the next wave.
      if (readyIn(id) <= wave) deferred.set(id, readyIn(id));
    }
  }

  return { waves: placed, deferred, unestimatedCost: missingCost, unestimated };
}
