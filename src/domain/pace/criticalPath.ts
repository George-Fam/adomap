/**
 * The critical path chart's numbers (Pace panel): the longest open dependency chain of a sprint,
 * how long it takes in sequence, and whether it fits in the days left.
 */
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workingDaysBetween } from '../calendar';
import { calendarDays, columnEnd, columnStart, time } from '../sprints';
import { recentAverage, velocities } from '../sprintReview';
import { isDone, isInProgress, isLate } from '../workspace';
import { medianCycleTime } from './cycleTime';
import type { PaceInput } from './input';
import { formatNumber, plural } from './stats';
import { sprintSummaries } from './velocity';

/** At or below this share of the capacity the chain is on track; above it, at risk; above 1, late. */
const SLACK = 0.8;

export type Verdict = 'on-track' | 'at-risk' | 'late';

interface Best {
  points: number;
  length: number;
  next: number | null;
}

/**
 * The chain with the most remaining points among `items` (ties: more items), following the
 * workspace's dependency links (`after`: successors by id). Links to items not in `items` do not
 * count. Items on a cycle are walked once. The chain comes in dependency order.
 */
export function longestChain(items: readonly WorkItem[], after: ReadonlyMap<number, readonly number[]>): WorkItem[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  const best = new Map<number, Best>();
  const visiting = new Set<number>();
  const better = (a: Best, b: Best | undefined): boolean =>
    !b || a.points > b.points || (a.points === b.points && a.length > b.length);
  /** Best chain starting at `id`. */
  function from(id: number): Best {
    const known = best.get(id);
    if (known) return known;
    visiting.add(id);
    const own = byId.get(id)?.points ?? 0;
    let top: Best = { points: own, length: 1, next: null };
    for (const n of after.get(id) ?? []) {
      if (!byId.has(n) || visiting.has(n)) continue;
      const t = from(n);
      const cand: Best = { points: own + t.points, length: 1 + t.length, next: n };
      if (better(cand, top)) top = cand;
    }
    visiting.delete(id);
    best.set(id, top);
    return top;
  }
  let start: number | null = null;
  for (const id of byId.keys()) {
    const t = from(id);
    if (better(t, start === null ? undefined : best.get(start))) start = id;
  }
  const out: WorkItem[] = [];
  for (let id = start; id !== null; id = best.get(id)?.next ?? null) {
    const it = byId.get(id);
    if (it) out.push(it);
  }
  return out;
}

/**
 * Days each item of an ordered chain takes, one after the other: the team's median cycle time
 * (at least 1 day) for an open item, and for an item in progress what is left of it (the median
 * minus the days since it was activated, at least 1 day). `now`: the as-of time in ms. With a team
 * calendar the median and the days since are in working days (as `medianCycleTime` gives them).
 */
export function sequentialDays(
  chain: readonly WorkItem[],
  median: number,
  now: number | null,
  calendar: TeamCalendar | null = null,
): number[] {
  const whole = Math.max(1, median);
  return chain.map((it) => {
    const since = time(it.activated);
    if (!isInProgress(it) || since === null || now === null) return whole;
    return Math.max(
      1,
      median - Math.max(0, calendar ? workingDaysBetween(calendar, since, now) : calendarDays(since, now)),
    );
  });
}

export interface CriticalPath {
  /** The open items of the chain, in dependency order. */
  chain: WorkItem[];
  /** Their story points. */
  points: number;
  /** Estimated in days (the median cycle time), else in points (the pace). */
  inDays: boolean;
  /** `working day` with a team calendar, else `day`. */
  day: string;
  /** The axis unit: `working days`, `days` or `pts`. */
  unit: string;
  /** Days per item when `inDays`, else empty. */
  estimate: number[];
  /** Each item's size on the axis: its days, or its points. */
  sizes: number[];
  total: number;
  /** Days of the sprint, and days left at the as-of time. */
  length: number;
  left: number;
  /** The days left, or the points the team usually finishes in them. */
  capacity: number;
  /** Points per day (pace only). */
  perDay: number;
  /** Finished sprints the pace averages (pace only). */
  sprintsUsed: number;
  median: { days: number; n: number } | null;
  verdict: Verdict;
  /** `On track`, `At risk`, `Late`. */
  label: string;
  /** Why, as a phrase after the label. */
  reason: string;
  /** Items of the chain past their target date. */
  late: Set<number>;
}

/** The longest open chain of `input.sprint` against the days left, or why there is none. */
export function criticalPath(input: PaceInput): CriticalPath | { note: string } {
  if (!input.usePoints) return { note: 'Critical path needs story points; this profile has no points field.' };
  const { model, asOf, calendar } = input;
  const col = model.columns[input.sprint];
  const open = model.groups
    .flatMap((g) => g.cells[input.sprint] ?? [])
    .filter((it) => input.visible(it.id) && !isDone(it));
  const chain = longestChain(open, input.links.after);
  if (chain.length < 2) {
    return {
      note:
        open.length === 0
          ? 'No open items in this sprint.'
          : 'No dependency chain among the open items of this sprint (a chain needs at least two linked items).',
    };
  }
  const points = chain.reduce((a, it) => a + (it.points ?? 0), 0);
  if (points <= 0) return { note: 'The items of the longest chain have no story points yet.' };

  const start = col ? columnStart(col) : null;
  const end = col ? columnEnd(col) : null;
  const now = time(asOf);
  // With the team's working days, only those count, as the estimates are in days of work.
  const days = (from: number, to: number): number =>
    calendar ? workingDaysBetween(calendar, from, to) : calendarDays(from, to);
  const day = calendar ? 'working day' : 'day';
  const length = start !== null && end !== null ? days(start, end) : 0;
  const left =
    start !== null && end !== null && now !== null
      ? Math.max(0, Math.min(length, days(Math.max(now, start), end)))
      : null;
  const fmt = formatNumber;
  if (left === null || length <= 0) {
    return {
      note:
        `The longest chain holds ${fmt(points)} pts in ${plural(chain.length, 'item')}, but there is no sprint ` +
        'end to compare it with: this sprint needs dates.',
    };
  }

  // Sequential estimate: the chain is done in order, so each item takes the team's median
  // cycle time. Without cycle times (date fields, finished items), the team's points per day.
  const median = medianCycleTime(input);
  const inDays = median !== null;
  const unit = inDays ? `${day}s` : 'pts';
  const estimate = median ? sequentialDays(chain, median.days, now, calendar) : [];
  const sizes = chain.map((it, k) => (inDays ? (estimate[k] ?? 0) : (it.points ?? 0)));
  const total = sizes.reduce((a, n) => a + n, 0);
  let perDay = 0;
  let capacity = left;
  let sprintsUsed = 0;
  if (!inDays) {
    // Pace: the mean of up to 3 finished sprints before this one, spread over this sprint's days.
    const before = velocities(model.columns, sprintSummaries(input), asOf, input.sprint, true)
      .filter((v) => v.index < input.sprint)
      .map((v) => v.value);
    const average = recentAverage(before);
    sprintsUsed = Math.min(3, before.length);
    if (average === null) {
      return {
        note:
          `The longest chain holds ${fmt(points)} pts in ${plural(chain.length, 'item')}, but there is no pace to ` +
          'compare it with: that needs finished items with activated and closed dates, or finished sprints before this one.',
      };
    }
    perDay = average / length;
    capacity = perDay * left;
  }
  const ratio = capacity > 0 ? total / capacity : Infinity;
  const verdict: Verdict = ratio <= SLACK ? 'on-track' : ratio <= 1 ? 'at-risk' : 'late';
  const label = { 'on-track': 'On track', 'at-risk': 'At risk', late: 'Late' }[verdict];
  let reason: string;
  if (left === 0) {
    reason = `the sprint is over and ${plural(chain.length, 'item')} of the chain ${chain.length === 1 ? 'is' : 'are'} still open`;
  } else if (median) {
    reason =
      `${plural(chain.length, 'item')} in sequence need about ${plural(total, day)} ` +
      `(median cycle time ${plural(median.days, day)}); ${plural(left, day)} left`;
  } else {
    reason =
      `no cycle time to estimate with (it needs finished items with activated and closed dates), so by pace: ` +
      `${fmt(total)} pts left on a chain of ${plural(chain.length, 'item')}, against ${fmt(capacity)} pts of pace in ` +
      `${plural(left, day)} (${fmt(perDay)} pts/${day}, average of the last ${sprintsUsed} sprints)`;
  }
  const late = new Set(chain.filter((it) => isLate(it, asOf)).map((it) => it.id));
  return {
    chain,
    points,
    inDays,
    day,
    unit,
    estimate,
    sizes,
    total,
    length,
    left,
    capacity,
    perDay,
    sprintsUsed,
    median,
    verdict,
    label,
    reason,
    late,
  };
}
