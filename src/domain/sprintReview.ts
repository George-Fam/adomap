import type { Profile } from '../api/generated/Profile';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapColumn } from './mapModel';
import { columnEnd, hasDates, isFinished, time } from './sprints';
import { isHeldBack, isInProgress } from './workspace';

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

const NONE: ReadonlySet<number> = new Set();

// `waiting` holds the items behind an open link (waitingNow). Only callers that read done work may leave it out.
export function classify(
  it: WorkItem,
  finish: string | null,
  profile: Profile,
  waiting: ReadonlySet<number> = NONE,
): Bucket {
  if (it.state_category === 'removed') return 'removed';
  if (it.state_category === 'completed') {
    const closed = time(it.closed);
    const end = columnEnd({ finish });
    return closed !== null && end !== null && closed >= end ? 'late' : 'done';
  }
  if (isHeldBack(it, waiting, profile)) return 'blocked';
  if (isInProgress(it)) return 'inProgress';
  return 'notStarted';
}

export function summarize(
  items: readonly WorkItem[],
  finish: string | null,
  profile: Profile,
  waiting: ReadonlySet<number> = NONE,
): Summary {
  const s = emptySummary();
  for (const it of items) {
    const a = s[classify(it, finish, profile, waiting)];
    a.count += 1;
    a.points += it.points ?? 0;
  }
  return s;
}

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

export function sprintIndices(columns: readonly MapColumn[]): number[] {
  const out: number[] = [];
  columns.forEach((c, i) => {
    if (c.path !== null) out.push(i);
  });
  return out;
}

export interface Velocity {
  index: number;
  name: string;
  value: number;
}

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

export function recentAverage(values: readonly number[], n = 3): number | null {
  const last = values.slice(-n);
  if (last.length === 0) return null;
  return last.reduce((a, b) => a + b, 0) / last.length;
}
