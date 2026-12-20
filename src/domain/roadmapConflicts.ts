/** Planning conflicts between two cards of the Roadmap: a dependency the plan does not respect. */

/** First and last sprint column a card is planned in; null when it has no sprint. */
export type Span = { readonly first: number; readonly last: number } | null;

export type ConflictKind = 'same' | 'before' | 'unplanned';

export interface Conflict {
  /** The predecessor: it must finish first. */
  pred: number;
  succ: number;
  /**
   * same: the successor starts in the sprint the predecessor ends. before: it starts earlier.
   * unplanned: the predecessor has no sprint while the successor has one.
   */
  kind: ConflictKind;
}

/**
 * The conflicts among the edges `[predecessor, successor]`. Only cards in `spans` count (the ones
 * the Roadmap shows). An edge is skipped when its predecessor is not open (done or removed: it no
 * longer constrains anything) or its successor has no sprint (nothing is planned to be wrong).
 */
export function findConflicts(
  edges: ReadonlyArray<readonly [number, number]>,
  spans: ReadonlyMap<number, Span>,
  isOpen: (id: number) => boolean,
): Conflict[] {
  const out: Conflict[] = [];
  for (const [pred, succ] of edges) {
    if (!spans.has(pred) || !spans.has(succ) || !isOpen(pred)) continue;
    const ps = spans.get(pred) ?? null;
    const ss = spans.get(succ) ?? null;
    if (!ss) continue;
    if (!ps) out.push({ pred, succ, kind: 'unplanned' });
    else if (ss.first < ps.last) out.push({ pred, succ, kind: 'before' });
    else if (ss.first === ps.last) out.push({ pred, succ, kind: 'same' });
  }
  return out;
}

/**
 * A card's plan on a date axis, for lanes whose teams keep different sprints: the first instant
 * of its first sprint, the first instant of its last sprint, and the first instant after it.
 */
export interface TimeSpan {
  readonly from: number;
  readonly lastFrom: number;
  readonly to: number;
}

/**
 * `findConflicts`'s rules for one edge on a date axis (the Roadmap's team lanes, #153): `same`
 * when the successor starts during the predecessor's last sprint, `before` when it starts
 * earlier, `unplanned` when only the successor has dates. Null when the predecessor is not open
 * or the successor has no dates.
 */
export function timeConflict(pred: TimeSpan | null, succ: TimeSpan | null, predOpen: boolean): ConflictKind | null {
  if (!predOpen || !succ) return null;
  if (!pred) return 'unplanned';
  if (succ.from < pred.lastFrom) return 'before';
  if (succ.from < pred.to) return 'same';
  return null;
}
