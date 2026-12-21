export type Span = { readonly first: number; readonly last: number } | null;

export type ConflictKind = 'same' | 'before' | 'unplanned';

export interface Conflict {
  pred: number;
  succ: number;
  kind: ConflictKind;
}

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

export interface TimeSpan {
  readonly from: number;
  readonly lastFrom: number;
  readonly to: number;
}

export function timeConflict(pred: TimeSpan | null, succ: TimeSpan | null, predOpen: boolean): ConflictKind | null {
  if (!predOpen || !succ) return null;
  if (!pred) return 'unplanned';
  if (succ.from < pred.lastFrom) return 'before';
  if (succ.from < pred.to) return 'same';
  return null;
}
