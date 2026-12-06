import type { WorkItem } from '../../api/generated/WorkItem';
import type { Edge } from './layout';

/** Per-wave limit unit: none (earliest start), card count, or story points. */
export type WaveCapUnit = 'none' | 'cards' | 'points';

export interface WaveCap {
  unit: WaveCapUnit;
  /** Capacity per wave, > 0. Ignored when `unit` is `none`. */
  limit: number;
}

export interface ScheduleInput {
  /** Earliest-start waves from `buildMap` (card id -> 0-based wave). Cards on or behind a cycle have none. */
  waves: ReadonlyMap<number, number>;
  /** Card dependencies, [predecessor, successor]. */
  edges: readonly Edge[];
  /** Card id -> item, for state, points, priority and rank. */
  items: ReadonlyMap<number, WorkItem>;
  /** Completed or removed: placed as early as possible and never counted against the limit. */
  isDone: (it: WorkItem) => boolean;
  /** Cards that compete for capacity. Others are placed as early as possible, like done cards. Default: all. */
  counts?: (id: number) => boolean;
  cap: WaveCap;
}

export interface Schedule {
  /** Card id -> wave (0-based). The same map as the input when there is no limit. */
  waves: ReadonlyMap<number, number>;
  /** Open cards moved right by the limit alone: id -> the wave they were ready in (0-based). */
  deferred: ReadonlyMap<number, number>;
  /** Points charged for an open card without points (points mode only, else null). */
  unestimatedCost: number | null;
  /** Open, counted cards without points (points mode only, else 0). */
  unestimated: number;
}

/**
 * Points charged for a card without points: the mean of the open cards that have points, or 1 when
 * none has. Not 0 (unestimated cards would then never fill a wave) and not a fixed 1 (that is tiny
 * on a 1-21 scale and large on a 0.5-3 scale). The mean keeps the team's own scale.
 */
export function unestimatedCost(points: readonly number[]): number {
  if (points.length === 0) return 1;
  return points.reduce((a, b) => a + b, 0) / points.length;
}

/**
 * Packs cards into waves with at most `cap.limit` cards (or points) of open work per wave.
 *
 * List scheduling: a card is ready in wave n when every predecessor sits in a wave before n. Ready
 * open cards are taken in order of (1) the longest chain of open successors, (2) priority (lower
 * first, missing last), (3) rank (lower first, missing last), (4) id. In points mode a card that does
 * not fit is skipped and a smaller one may fill the gap; a card larger than the limit on its own
 * still goes, alone, in the first wave where it comes first. Cards not taken wait for the next wave.
 * Done and non-counted cards take no capacity. With no limit the input waves come back unchanged.
 */
export function scheduleWaves(input: ScheduleInput): Schedule {
  const { waves, cap } = input;
  if (cap.unit === 'none' || !(cap.limit > 0)) {
    return { waves, deferred: new Map(), unestimatedCost: null, unestimated: 0 };
  }

  // Only cards with a base wave: they form a DAG and all their predecessors have one too.
  const ids = [...waves.keys()];
  const preds = new Map<number, number[]>(ids.map((id) => [id, []]));
  const succs = new Map<number, number[]>(ids.map((id) => [id, []]));
  const seen = new Set<string>();
  for (const [p, s] of input.edges) {
    if (p === s || !waves.has(p) || !waves.has(s) || seen.has(`${p}>${s}`)) continue;
    seen.add(`${p}>${s}`);
    preds.get(s)?.push(p);
    succs.get(p)?.push(s);
  }

  const counts = input.counts ?? (() => true);
  const item = (id: number): WorkItem | undefined => input.items.get(id);
  const isOpen = (id: number): boolean => {
    const it = item(id);
    return it !== undefined && !input.isDone(it);
  };
  const competes = (id: number): boolean => isOpen(id) && counts(id);

  // Longest chain of open successors. Successors always have a later base wave: go from the right.
  const depth = new Map<number, number>();
  const byWaveDesc = [...ids].sort((a, b) => (waves.get(b) ?? 0) - (waves.get(a) ?? 0));
  for (const id of byWaveDesc) {
    let d = 0;
    for (const s of succs.get(id) ?? []) d = Math.max(d, (isOpen(s) ? 1 : 0) + (depth.get(s) ?? 0));
    depth.set(id, d);
  }

  // Cost of a card in the limit's unit.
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
  /** Wave a card became ready in: one after its latest predecessor. */
  const readyIn = (id: number): number => {
    let w = 0;
    for (const p of preds.get(id) ?? []) w = Math.max(w, (placed.get(p) ?? 0) + 1);
    return w;
  };
  const left = new Map<number, number>(ids.map((id) => [id, preds.get(id)?.length ?? 0]));
  /** Ready, not yet placed. */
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
      // Ready in this wave or earlier but not placed: the limit held it back. Cards released by
      // this wave are only ready in the next one.
      if (readyIn(id) <= wave) deferred.set(id, readyIn(id));
    }
  }

  return { waves: placed, deferred, unestimatedCost: missingCost, unestimated };
}
