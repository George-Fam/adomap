export type ConflictKind = 'same' | 'before' | 'unplanned';

export interface Conflict {
  pred: number;
  succ: number;
  kind: ConflictKind;
}

export interface TimeSpan {
  readonly from: number;
  readonly lastFrom: number;
  readonly to: number;
}

export interface Planned {
  readonly paths: ReadonlySet<string>;
  readonly dated: TimeSpan | null;
}

function timeConflict(pred: TimeSpan, succ: TimeSpan): ConflictKind | null {
  if (succ.from < pred.lastFrom) return 'before';
  if (succ.from < pred.to) return 'same';
  return null;
}

// Undated sprints have no time order (their tree position is not chronological), so 'before' requires dates on both sides.
// Without a dated conflict, 'same' applies only when both cards sit in the exact same single sprint.
export function plannedConflict(pred: Planned, succ: Planned): ConflictKind | null {
  if (succ.paths.size === 0) return null;
  if (pred.paths.size === 0) return 'unplanned';
  const timed = pred.dated && succ.dated ? timeConflict(pred.dated, succ.dated) : null;
  if (timed) return timed;
  const [only] = pred.paths;
  return pred.paths.size === 1 && succ.paths.size === 1 && only !== undefined && succ.paths.has(only) ? 'same' : null;
}

export function findConflicts(
  openEdges: ReadonlyArray<readonly [number, number]>,
  planned: ReadonlyMap<number, Planned>,
): Conflict[] {
  return openEdges.flatMap(([pred, succ]) => {
    const p = planned.get(pred);
    const s = planned.get(succ);
    const kind = p && s ? plannedConflict(p, s) : null;
    return kind ? [{ pred, succ, kind }] : [];
  });
}
