import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workingDaysBetween } from '../calendar';
import { calendarDays, columnEnd, columnStart, time } from '../sprints';
import { recentAverage, velocities } from '../sprintReview';
import { isDone, isInProgress, isLate } from '../workspace';
import { cycleUnit, medianCycleTime } from './cycleTime';
import type { PaceInput } from './input';
import { formatNumber, plural } from './stats';
import { unitOf, unitWords, type BurndownUnit } from './unit';
import { sprintSummaries } from './velocity';

const SLACK = 0.8;

export type Verdict = 'on-track' | 'at-risk' | 'late';

interface Best {
  points: number;
  length: number;
  next: number | null;
}

interface Step {
  id: number;
  own: number;
  top: Best;
  tried: number;
}

export function longestChain(
  items: readonly WorkItem[],
  after: ReadonlyMap<number, readonly number[]>,
  sizeOf: (it: WorkItem) => number = (it) => it.points ?? 0,
): WorkItem[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  const best = new Map<number, Best>();
  const visiting = new Set<number>();
  const better = (a: Best, b: Best | undefined): boolean =>
    !b || a.points > b.points || (a.points === b.points && a.length > b.length);
  const enter = (id: number): Step => {
    visiting.add(id);
    const it = byId.get(id);
    const own = it ? sizeOf(it) : 0;
    return { id, own, top: { points: own, length: 1, next: null }, tried: 0 };
  };
  const from = (root: number): Best => {
    const path = best.has(root) ? [] : [enter(root)];
    for (let step = path.at(-1); step; step = path.at(-1)) {
      const { id, own } = step;
      const n = after.get(id)?.[step.tried];
      if (n === undefined) {
        visiting.delete(id);
        best.set(id, step.top);
        path.pop();
        continue;
      }
      const usable = byId.has(n) && !visiting.has(n);
      const t = best.get(n);
      if (usable && !t) {
        path.push(enter(n));
        continue;
      }
      step.tried += 1;
      if (!usable || !t) continue;
      const cand: Best = { points: own + t.points, length: 1 + t.length, next: n };
      if (better(cand, step.top)) step.top = cand;
    }
    return best.get(root) as Best;
  };
  let start: number | null = null;
  for (const id of byId.keys()) {
    const t = from(id);
    const top = start === null ? undefined : best.get(start);
    // One big item is not a chain: any two linked items come before it.
    const linked = Number(t.length > 1) - Number((top?.length ?? 0) > 1);
    if (linked > 0 || (linked === 0 && better(t, top))) start = id;
  }
  const out: WorkItem[] = [];
  for (let id = start; id !== null; id = best.get(id)?.next ?? null) {
    const it = byId.get(id);
    if (it) out.push(it);
  }
  return out;
}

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
  chain: WorkItem[];
  points: number;
  inDays: boolean;
  day: string;
  measure: BurndownUnit;
  unit: string;
  estimate: number[];
  sizes: number[];
  total: number;
  length: number;
  left: number;
  capacity: number;
  perDay: number;
  sprintsUsed: number;
  median: { days: number; n: number } | null;
  verdict: Verdict;
  label: string;
  reason: string;
  late: Set<number>;
}

export function criticalPath(input: PaceInput): CriticalPath | { note: string } {
  const measure = unitOf(input);
  const words = unitWords(measure);
  const sizeOf = (it: WorkItem): number => (measure === 'count' ? 1 : (it.points ?? 0));
  const { model, asOf, calendar } = input;
  const col = model.columns[input.sprint];
  const open = model.groups
    .flatMap((g) => g.cells[input.sprint] ?? [])
    .filter((it) => input.visible(it.id) && !isDone(it));
  const chain = longestChain(open, input.links.open.after, sizeOf);
  if (chain.length < 2) {
    return {
      note:
        open.length === 0
          ? 'No open items in this sprint.'
          : 'No dependency chain among open items in this sprint. A chain needs at least two linked items.',
    };
  }
  const points = chain.reduce((a, it) => a + sizeOf(it), 0);
  if (points <= 0) return { note: 'Items on the longest chain have no points yet.' };

  const start = col ? columnStart(col) : null;
  const end = col ? columnEnd(col) : null;
  const now = time(asOf);
  const days = (from: number, to: number): number =>
    calendar ? workingDaysBetween(calendar, from, to) : calendarDays(from, to);
  const day = cycleUnit(calendar);
  const length = start !== null && end !== null ? days(start, end) : 0;
  const left =
    start !== null && end !== null && now !== null
      ? Math.max(0, Math.min(length, days(Math.max(now, start), end)))
      : null;
  const fmt = formatNumber;
  const across =
    measure === 'count'
      ? plural(chain.length, 'item')
      : `${words.amount(points)} across ${plural(chain.length, 'item')}`;
  if (left === null || length <= 0) {
    return {
      note: `The longest chain has ${across}, but this sprint has no dates to compare against.`,
    };
  }

  // Fall back from median cycle time to points-per-day pace when cycle times are unavailable.
  const median = medianCycleTime(input);
  const inDays = median !== null;
  const unit = inDays ? `${day}s` : words.short;
  const estimate = median ? sequentialDays(chain, median.days, now, calendar) : [];
  const sizes = chain.map((it, k) => (inDays ? (estimate[k] ?? 0) : sizeOf(it)));
  const total = sizes.reduce((a, n) => a + n, 0);
  let perDay = 0;
  let capacity = left;
  let sprintsUsed = 0;
  if (!inDays) {
    const before = velocities(model.columns, sprintSummaries(input), asOf, input.sprint, measure === 'points')
      .filter((v) => v.index < input.sprint)
      .map((v) => v.value);
    const average = recentAverage(before);
    sprintsUsed = Math.min(3, before.length);
    if (average === null) {
      return {
        note:
          `The longest chain has ${across}, but there is no pace to ` +
          'compare against. This needs finished items with activated and closed dates, or earlier finished sprints.',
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
    reason = `the sprint is over and ${plural(chain.length, 'item')} on the chain ${chain.length === 1 ? 'is' : 'are'} still open`;
  } else if (median) {
    reason =
      `${plural(chain.length, 'item')} in sequence need about ${plural(total, day)} ` +
      `(median cycle time ${plural(median.days, day)}); ${plural(left, day)} left`;
  } else {
    reason =
      `no cycle time to estimate with (it needs finished items with activated and closed dates), so by pace: ` +
      `${measure === 'count' ? `${words.amount(total)} still open on the chain` : `${words.amount(total)} left on a chain of ${plural(chain.length, 'item')}`}, ` +
      `against ${words.amount(capacity)} of pace in ` +
      `${plural(left, day)} (${fmt(perDay)} ${words.word(perDay)}/${day}, average of the last ${sprintsUsed} sprints)`;
  }
  const late = new Set(chain.filter((it) => isLate(it, asOf)).map((it) => it.id));
  return {
    chain,
    points,
    inDays,
    day,
    measure,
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
