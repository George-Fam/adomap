import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import { columnEnd, columnStart, hasDates, isFinished, time } from '../../domain/sprints';
import { isBlocked, isInProgress } from '../../domain/workspace';

export type Bucket = 'done' | 'late' | 'blocked' | 'inProgress' | 'notStarted' | 'removed';
export const BUCKETS: readonly Bucket[] = ['done', 'late', 'inProgress', 'blocked', 'notStarted', 'removed'];

export interface Amount {
  count: number;
  points: number;
}
export type Summary = Record<Bucket, Amount>;

export function emptySummary(): Summary {
  const s = {} as Summary;
  for (const b of BUCKETS) s[b] = { count: 0, points: 0 };
  return s;
}

/** Which bucket an item of a sprint falls in. Done is on time when closed by the sprint's finish (or dates are unknown). */
export function classify(it: WorkItem, finish: string | null, profile: Profile): Bucket {
  if (it.state_category === 'removed') return 'removed';
  if (it.state_category === 'completed') {
    const closed = time(it.closed);
    const end = columnEnd({ finish });
    return closed !== null && end !== null && closed >= end ? 'late' : 'done';
  }
  if (isBlocked(it, profile)) return 'blocked';
  if (isInProgress(it)) return 'inProgress';
  return 'notStarted';
}

export function summarize(items: readonly WorkItem[], finish: string | null, profile: Profile): Summary {
  const s = emptySummary();
  for (const it of items) {
    const a = s[classify(it, finish, profile)];
    a.count += 1;
    a.points += it.points ?? 0;
  }
  return s;
}

/** Items that count as committed: everything but removed. */
export function committed(s: Summary): Amount {
  let count = 0;
  let points = 0;
  for (const b of BUCKETS) {
    if (b === 'removed') continue;
    count += s[b].count;
    points += s[b].points;
  }
  return { count, points };
}

/** Indices (into columns) of real iterations, in column order. */
export function sprintIndices(columns: readonly MapColumn[]): number[] {
  const out: number[] = [];
  columns.forEach((c, i) => {
    if (c.path !== null) out.push(i);
  });
  return out;
}

/**
 * Default sprint: the one running at `asOf`; else the last one started; with no dates, the first
 * with open work. `open[i]` says whether column i has open (not done) cards.
 */
export function defaultSprint(columns: readonly MapColumn[], asOf: string, open: readonly boolean[]): number | null {
  const idx = sprintIndices(columns);
  if (idx.length === 0) return null;
  const now = time(asOf);
  if (columns.some(hasDates) && now !== null) {
    let lastStarted: number | null = null;
    for (const i of idx) {
      const s = columnStart(columns[i] ?? { start: null });
      const e = columnEnd(columns[i] ?? { finish: null });
      if (s === null) continue;
      if (s <= now && (e === null || now < e)) return i;
      if (s <= now) lastStarted = i;
    }
    if (lastStarted !== null) return lastStarted;
    return idx[0] ?? null;
  }
  return idx.find((i) => open[i]) ?? idx[0] ?? null;
}

export interface Velocity {
  index: number;
  name: string;
  value: number;
}

/**
 * Done per finished sprint, in column order. Without dates, the sprints before `chosen` count as finished.
 */
export function velocities(
  columns: readonly MapColumn[],
  perSprint: ReadonlyMap<number, Summary>,
  asOf: string,
  chosen: number,
  usePoints: boolean,
): Velocity[] {
  const dated = columns.some(hasDates);
  const out: Velocity[] = [];
  for (const i of sprintIndices(columns)) {
    const c = columns[i];
    if (!c) continue;
    const finished = dated ? isFinished(c, asOf) : i < chosen;
    if (!finished) continue;
    const d = perSprint.get(i)?.done;
    out.push({ index: i, name: c.name, value: d ? (usePoints ? d.points : d.count) : 0 });
  }
  return out;
}

/** Mean of the last `n` values, or null when there are none. */
export function recentAverage(values: readonly number[], n = 3): number | null {
  const last = values.slice(-n);
  if (last.length === 0) return null;
  return last.reduce((a, b) => a + b, 0) / last.length;
}
