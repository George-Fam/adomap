/**
 * The sprint burndown's numbers (Pace panel): the sprint's day boundaries, the history request
 * for them, and the open points at each boundary split by status. No DOM.
 */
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

/** Which history items a chart counts: `countsIn` of the pace input, or any test predicate. */
export type Counts = (it: Pick<HistoryItem, 'id' | 'item_type'>) => boolean;

/** The history request takes at most 60 instants: the start of the sprint and the end of each day. */
const MAX_DAYS = 59;

export type BurndownStatus = 'ready' | 'progress' | 'blocked';

export interface BurndownMini {
  id: number;
  title: string;
  points: number;
}

/** What a day changed: cards finished, cards that joined the sprint, cards that became blocked. */
export interface BurndownEvents {
  completed: BurndownMini[];
  added: BurndownMini[];
  blocked: BurndownMini[];
}

/**
 * One point of the chart: the start of the sprint (`x` 0) or the end of a day. With "all days",
 * every day; with "working days only", the working days, each ending where the next starts.
 */
export interface BurndownPoint {
  /** Position on the axis (0 to the last point). */
  x: number;
  /** The day boundary whose snapshot it shows (an index into the boundaries). */
  boundary: number;
  /** "Start", or the day it ends. */
  label: string;
  /** The day it ends; null for the start. */
  day: Date | null;
  /** The tooltip's and the day list's title. */
  title: string;
  /** All days: the day it ends is not a working day. */
  off: boolean;
  /** Working days only: non-working days folded into it (those right after its day). */
  folded: number;
  /**
   * The day is not over (all days), or the next working day has not started (working days only), so
   * the point shows the snapshot as of now instead of waiting for it ("so far").
   */
  sofar: boolean;
  /** Null while the boundary is not reached yet. */
  remaining: Record<BurndownStatus, number> | null;
  events: BurndownEvents | null;
  /** Share of the start the ideal line has left here. */
  ideal: number;
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `YYYY-MM-DDTHH:MM:SSZ`, the form the history request and its answer use. */
export function canonical(t: Date): string {
  return `${t.toISOString().slice(0, 19)}Z`;
}

/**
 * The sprint's day boundaries: local midnights from the first day to the midnight after the last
 * (`columnStart`, `columnEnd`: whole local days, #91). Null without dates.
 */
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

/**
 * Open points of a snapshot by status, and each counted card's status. Done is the profile's
 * completed category. "Blocked or waiting" is blocked by the profile (`isBlocked`: a blocked state
 * or the blocked flag at the instant, as the Blockers view and the Sprint view's Blocked tile count)
 * plus the "ready" rule of the map: a direct predecessor that is still open.
 */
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

/** The burndown of a sprint: its day boundaries and the history request for them, or why there is none. */
export type BurndownPlan =
  | { note: string }
  | {
      /** Local midnights from the sprint's first day to the one after its last. */
      bounds: Date[];
      /** The view's as-of time (ms): boundaries after it are not fetched. */
      nowMs: number;
      /** `nowMs` as an instant, fetched for the working day still running. */
      nowInstant: string;
      request: HistoryRequest;
    };

/** The history the burndown of `input.sprint` needs. */
export function burndownPlan(input: PaceInput): BurndownPlan {
  if (!input.usePoints) return { note: 'The burndown needs story points; this profile has no points field.' };
  const col = input.model.columns[input.sprint];
  const bounds = col?.path ? dayBoundaries(columnStart(col), columnEnd(col)) : null;
  if (!col?.path || !bounds) return { note: 'The burndown needs a sprint with start and finish dates.' };
  if (bounds.length - 1 > MAX_DAYS) return { note: 'This sprint is too long for the burndown.' };
  // The history request's "now": the view's as-of time. Boundaries after it are not fetched (the host
  // would list them as future); "now" itself is, for the working day still running.
  const nowMs = time(input.asOf) ?? Date.now();
  const nowInstant = canonical(new Date(nowMs));
  const past = bounds.filter((b) => b.getTime() <= nowMs).map(canonical);
  const instants = past.length < bounds.length ? [...past, nowInstant] : past;
  return { bounds, nowMs, nowInstant, request: { instants, iteration: col.path } };
}

/**
 * Which days count: `working[i]` for the day starting at `bounds[i]`; whether "Working days only"
 * changes anything (some days are working days, some are not); and whether it applies when `want`.
 */
export function burndownDays(
  calendar: TeamCalendar | null,
  bounds: readonly Date[],
  want: boolean,
): { working: boolean[]; switchable: boolean; only: boolean } {
  const working = workingFlags(calendar, bounds);
  const switchable = working.some(Boolean) && working.some((w) => !w);
  return { working, switchable, only: switchable && want };
}

/** The points of the chosen view (see `BurndownPoint`). */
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
      // Today, working day or not: show it as of now.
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
    // The next working day has not started, but this one has: show it as of now.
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

/**
 * The burndown's points from the history answer: open points by status at each point, and what
 * changed since the one before. `counts`: the items counted (`countsIn`); `only`: working days only
 * (see `burndownDays`).
 */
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

/** Open points at a point, all statuses; 0 before it is reached. */
export function burndownTotal(p: BurndownPoint): number {
  return p.remaining ? p.remaining.ready + p.remaining.progress + p.remaining.blocked : 0;
}

/**
 * The ideal line: down to zero from the open points at the first point with data (a mid-sprint
 * import has none before it), as the share `ideal` of the sprint left there. `at` is null before that point.
 */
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
