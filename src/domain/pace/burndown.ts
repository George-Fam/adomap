import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import { idealShares, workingAxis, workingFlags } from '../calendar';
import { calendarDays, columnEnd, columnStart, time } from '../sprints';
import { isBlocked, isDone, isInProgress } from '../workspace';
import type { PaceInput } from './input';
import { plural } from './stats';
import type { BurndownUnit } from './unit';

export type Counts = (it: Pick<HistoryItem, 'id' | 'item_type'>) => boolean;

// The history request takes at most 60 instants: sprint start plus one per day.
const MAX_DAYS = 59;

export type BurndownStatus = 'ready' | 'progress' | 'blocked';

export interface BurndownMini {
  id: number;
  title: string;
  points: number;
}

export interface BurndownEvents {
  completed: BurndownMini[];
  added: BurndownMini[];
  blocked: BurndownMini[];
}

export interface BurndownPoint {
  x: number;
  boundary: number;
  label: string;
  day: Date | null;
  title: string;
  off: boolean;
  folded: number;
  sofar: boolean;
  remaining: Record<BurndownStatus, number> | null;
  events: BurndownEvents | null;
  ideal: number;
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// History requests and answers expect whole-second UTC timestamps (no fractional seconds).
export function canonical(t: Date): string {
  return `${t.toISOString().slice(0, 19)}Z`;
}

function dayBoundaries(start: number | null, end: number | null): Date[] | null {
  if (start === null || end === null) return null;
  const first = new Date(start);
  const days = calendarDays(start, end - 1) + 1;
  if (days < 1) return null;
  return Array.from(
    { length: days + 1 },
    (_, k) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + k),
  );
}

function classify(
  snap: HistorySnapshot,
  profile: Profile,
  counts: Counts,
): { sum: Record<BurndownStatus, number>; status: Map<number, BurndownStatus | 'done'> } {
  const all = new Map<number, HistoryItem>();
  for (const it of [...snap.predecessors, ...snap.items]) all.set(it.id, it);
  const waiting = new Set<number>();
  for (const d of snap.dependencies) {
    const p = all.get(d.predecessor);
    if (p && !isDone(p)) waiting.add(d.successor);
  }
  const sum: Record<BurndownStatus, number> = { ready: 0, progress: 0, blocked: 0 };
  const status = new Map<number, BurndownStatus | 'done'>();
  for (const it of snap.items) {
    if (it.state_category === 'removed' || !counts(it)) continue;
    if (it.state_category === 'completed') {
      status.set(it.id, 'done');
      continue;
    }
    const k: BurndownStatus =
      isBlocked(it, profile) || waiting.has(it.id) ? 'blocked' : isInProgress(it) ? 'progress' : 'ready';
    status.set(it.id, k);
    sum[k] += it.points ?? 0;
  }
  return { sum, status };
}

function changes(prev: HistorySnapshot, now: HistorySnapshot, profile: Profile, counts: Counts): BurndownEvents {
  const before = classify(prev, profile, counts).status;
  const after = classify(now, profile, counts).status;
  const byId = new Map(now.items.map((i) => [i.id, i]));
  const mini = (id: number): BurndownMini => {
    const it = byId.get(id);
    return { id, title: it?.title ?? `#${id}`, points: it?.points ?? 0 };
  };
  const out: BurndownEvents = { completed: [], added: [], blocked: [] };
  for (const [id, st] of after) {
    const was = before.get(id);
    if (st === 'done' && was !== 'done') out.completed.push(mini(id));
    if (was === undefined) out.added.push(mini(id));
    if (st === 'blocked' && was !== undefined && was !== 'blocked' && was !== 'done') out.blocked.push(mini(id));
  }
  return out;
}

function dayLabel(d: Date): string {
  return `${WEEKDAYS[d.getDay()] ?? ''} ${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}`;
}

export type BurndownPlan =
  | { note: string }
  | {
      bounds: Date[];
      nowMs: number;
      nowInstant: string;
      request: HistoryRequest;
    };

export function burndownPlan(
  input: PaceInput,
  unit: BurndownUnit = 'points',
  chart: 'Burndown' | 'Cumulative flow' = 'Burndown',
): BurndownPlan {
  if (unit === 'points' && !input.usePoints) return { note: `${chart} needs points. Set a points field in Profile.` };
  const col = input.model.columns[input.sprint];
  const bounds = col?.path ? dayBoundaries(columnStart(col), columnEnd(col)) : null;
  if (!col?.path || !bounds) return { note: `${chart} needs a sprint with start and finish dates.` };
  if (bounds.length - 1 > MAX_DAYS) return { note: `This sprint is too long for the ${chart.toLowerCase()}.` };
  // Skip boundaries after as-of (the host marks them future) and append as-of itself for the running day.
  const nowMs = time(input.asOf) ?? Date.now();
  const nowInstant = canonical(new Date(nowMs));
  const past = bounds.filter((b) => b.getTime() <= nowMs).map(canonical);
  const instants = past.length < bounds.length ? [...past, nowInstant] : past;
  return { bounds, nowMs, nowInstant, request: { instants, iteration: col.path } };
}

export function burndownDays(
  calendar: TeamCalendar | null,
  bounds: readonly Date[],
  want: boolean,
): { working: boolean[]; switchable: boolean; only: boolean } {
  const working = workingFlags(calendar, bounds);
  const switchable = working.some(Boolean) && working.some((w) => !w);
  return { working, switchable, only: switchable && want };
}

export function burndownPoints(
  bounds: readonly Date[],
  working: readonly boolean[],
  only: boolean,
  nowMs: number,
  remainingAt: (boundary: number, sofar: boolean) => Record<BurndownStatus, number> | null,
  eventsBetween: (from: number, to: number, sofar: boolean) => BurndownEvents | null,
): BurndownPoint[] {
  const axis = only ? workingAxis(working) : null;
  const base = (x: number, boundary: number, prev: number | null, sofar = false) => ({
    x,
    boundary,
    sofar,
    remaining: remainingAt(boundary, sofar),
    events: prev === null ? null : eventsBetween(prev, boundary, sofar),
  });
  if (!axis) {
    const shares = idealShares(working);
    return bounds.map((_, i) => {
      const day = i === 0 ? null : (bounds[i - 1] as Date);
      const off = day !== null && working[i - 1] === false;
      const label = day ? dayLabel(day) : 'Start';
      const sofar = day !== null && day.getTime() <= nowMs && (bounds[i] as Date).getTime() > nowMs;
      return {
        ...base(i, i, i === 0 ? null : i - 1, sofar),
        label,
        day,
        title: day
          ? `End of ${label}${off ? ' (non-working day)' : ''}${sofar ? ', so far (day not over)' : ''}`
          : 'Sprint start',
        off,
        folded: 0,
        ideal: shares[i] ?? 0,
      };
    });
  }
  const total = axis.ends.length;
  const first = bounds[axis.start] as Date;
  const out: BurndownPoint[] = [
    {
      ...base(0, axis.start, null),
      label: 'Start',
      day: null,
      title:
        axis.start === 0
          ? 'Sprint start'
          : `Start of ${dayLabel(first)}, after ${plural(axis.start, 'non-working day')}`,
      off: false,
      folded: 0,
      ideal: 1,
    },
  ];
  axis.ends.forEach((e, n) => {
    const day = bounds[e.day] as Date;
    const label = dayLabel(day);
    const folded = e.boundary - e.day - 1;
    const sofar = (bounds[e.boundary] as Date).getTime() > nowMs && (bounds[e.day] as Date).getTime() <= nowMs;
    const wait = sofar
      ? `, so far (${nowMs < (bounds[e.day + 1] as Date).getTime() ? 'day' : 'days off'} not over)`
      : '';
    out.push({
      ...base(n + 1, e.boundary, out[n]?.boundary ?? axis.start, sofar),
      label,
      day,
      title: `End of ${label}${wait}${folded > 0 ? `, with the ${plural(folded, 'non-working day')} after it` : ''}`,
      off: false,
      folded,
      ideal: 1 - (n + 1) / total,
    });
  });
  return out;
}

export function burndownSeries(
  plan: { bounds: readonly Date[]; nowMs: number; nowInstant: string },
  snaps: readonly HistorySnapshot[],
  profile: Profile,
  counts: Counts,
  days: { working: readonly boolean[]; only: boolean },
): BurndownPoint[] {
  const { bounds } = plan;
  const bySnap = new Map(snaps.map((x) => [x.instant, x]));
  const snapAt = (b: number): HistorySnapshot | undefined => {
    const at = bounds[b];
    return at ? bySnap.get(canonical(at)) : undefined;
  };
  return burndownPoints(
    bounds,
    days.working,
    days.only,
    plan.nowMs,
    (b, sofar) => {
      const snap = sofar ? bySnap.get(plan.nowInstant) : snapAt(b);
      return snap ? classify(snap, profile, counts).sum : null;
    },
    (from, to, sofar) => {
      const prev = snapAt(from);
      const now = sofar ? bySnap.get(plan.nowInstant) : snapAt(to);
      return prev && now ? changes(prev, now, profile, counts) : null;
    },
  );
}

export function burndownTotal(p: BurndownPoint): number {
  return p.remaining ? p.remaining.ready + p.remaining.progress + p.remaining.blocked : 0;
}

// Start the ideal line at the first point with data to handle mid-sprint imports.
export function idealLine(points: readonly BurndownPoint[]): {
  start: number;
  at: (p: BurndownPoint) => number | null;
} {
  const base = points.find((p) => p.remaining !== null);
  const start = base ? burndownTotal(base) : 0;
  const share = base?.ideal ?? 0;
  return {
    start,
    at: (p) => (!base || p.x < base.x ? null : share > 0 ? (start * p.ideal) / share : 0),
  };
}
