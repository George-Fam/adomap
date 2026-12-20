/**
 * Cycle time ("time to finish"): finished items of the last sprints with their cycle time (activated
 * to closed), its percentile and median, the trend against the sprints before, and the items that
 * took much longer than the rest. The critical path estimates with its median; the MCP server's
 * `get_cycle_time` gives all of it. The app shows no cycle time view of its own.
 */
import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workingDaysBetween } from '../calendar';
import { calendarDays, currentIndex, isFinished, time } from '../sprints';
import { sprintIndices } from '../sprintReview';
import type { PaceInput } from './input';
import { formatNumber, percentile, plural } from './stats';

/** How many sprints the cycle time window spans at most: the finished ones and the running one. */
export const CYCLE_WINDOW = 6;
/** The percentile the summary states ("85% of items finish within..."). */
export const CYCLE_PERCENT = 85;
/**
 * Fewer finished items than this: no percentile, median, trend or outliers. With 5 items the 85th
 * percentile (nearest rank) is the slowest of them, and each more item moves it by one rank at
 * most; below 5 a percentile is one or two items' anecdote.
 */
export const MIN_FINISHED = 5;
/**
 * An item is an outlier when its cycle time is more than this many times the 85th percentile. The
 * 85th percentile is already the slow end (15% of items take longer by definition), so the list
 * must not just repeat the slowest 15%: half as much again over it is the usual "far out" fence
 * (Tukey's 1.5) applied to the percentile the summary states, and leaves the list empty most sprints.
 */
export const OUTLIER_FACTOR = 1.5;
/**
 * The trend calls a change "about the same" up to this share of the earlier value, or one day,
 * whichever is more. Cycle times are whole days, so one day is the step of the measure; and over
 * 6 sprints of a usual team (10 to 40 items) the 85th percentile moves by about a fifth when one
 * item crosses it, so a smaller change is noise, not a trend.
 */
export const TREND_TOLERANCE = 0.2;

/** The unit: working days with a team calendar, calendar days without. */
export const cycleUnit = (calendar: TeamCalendar | null): string => (calendar ? 'working day' : 'day');

export interface FinishedItem {
  item: WorkItem;
  closed: number;
  days: number;
}

export interface CycleData {
  finished: FinishedItem[];
  /** Items without a usable activated or closed date, left out. */
  skippedFinished: number;
  /** The names of the first and last sprint of the window. */
  from: string;
  to: string;
  /** The percentile of the finished items' cycle times, null when there are none. */
  p: number | null;
}

/**
 * The sprints (indices) of the rolling window, the last finished ones and the running one (`now`,
 * at most `CYCLE_WINDOW`), and the ones just before it (`before`, at most as many).
 */
function windows(input: PaceInput): { now: number[]; before: number[] } {
  const { model, asOf } = input;
  const dated = model.columns.some((c) => c.path !== null && c.start && c.finish);
  const running = currentIndex(model.columns, asOf);
  const past = sprintIndices(model.columns).filter((i) => {
    const c = model.columns[i];
    if (!c) return false;
    return dated ? isFinished(c, asOf) || i === running : i <= input.sprint;
  });
  const now = past.slice(-CYCLE_WINDOW);
  return { now, before: past.slice(-2 * CYCLE_WINDOW, -now.length || undefined) };
}

/** Finished items of the sprints `win` with their cycle time, and how many lack usable dates. */
function finishedIn(input: PaceInput, win: readonly number[]): { finished: FinishedItem[]; skipped: number } {
  const { model, calendar } = input;
  // Working days with a team calendar, calendar days without.
  const span = (from: number, to: number): number =>
    calendar ? workingDaysBetween(calendar, from, to) : calendarDays(from, to);
  const seen = new Set<number>();
  const finished: FinishedItem[] = [];
  let skipped = 0;
  for (const i of win) {
    for (const g of model.groups) {
      for (const it of g.cells[i] ?? []) {
        if (it.state_category !== 'completed' || !input.visible(it.id) || seen.has(it.id)) continue;
        seen.add(it.id);
        const a = time(it.activated);
        const c = time(it.closed);
        if (a === null || c === null || c < a) skipped += 1;
        else finished.push({ item: it, closed: c, days: span(a, c) });
      }
    }
  }
  return { finished, skipped };
}

const days = (list: readonly FinishedItem[]): number[] => list.map((f) => f.days);

/** Finished items of the window with their cycle time. */
export function cycleData(input: PaceInput): CycleData {
  const { model } = input;
  const win = windows(input).now;
  const { finished, skipped } = finishedIn(input, win);
  const p = percentile(days(finished), CYCLE_PERCENT);
  const name = (i: number | undefined): string => (i === undefined ? '' : (model.columns[i]?.name ?? ''));
  return { finished, skippedFinished: skipped, from: name(win[0]), to: name(win[win.length - 1]), p };
}

export type TrendDirection = 'same' | 'faster' | 'slower';

/** The window's 85th percentile against the sprints' just before it. */
export interface CycleTrend {
  /** The 85th percentile of the sprints before the window, and of the window. */
  before: number;
  now: number;
  direction: TrendDirection;
  /** The sprints before the window: how many, first and last. */
  sprints: number;
  from: string;
  to: string;
}

export interface TimeToFinish extends CycleData {
  /** How many sprints the window spans. */
  sprints: number;
  /** Null with fewer than `MIN_FINISHED` finished items (so is `median`). */
  median: number | null;
  /** Null without enough finished items in the window or in the sprints before it. */
  trend: CycleTrend | null;
  /** Items over `OUTLIER_FACTOR` times the 85th percentile, slowest first; empty without a percentile. */
  outliers: FinishedItem[];
}

/** "same" within `TREND_TOLERANCE` of `before` (at least a day); else faster (fewer days) or slower. */
export function trendOf(before: number, now: number): TrendDirection {
  if (Math.abs(now - before) <= Math.max(1, TREND_TOLERANCE * before)) return 'same';
  return now < before ? 'faster' : 'slower';
}

/** The items over `OUTLIER_FACTOR` times `p`, slowest first. */
export function outliersOf(finished: readonly FinishedItem[], p: number): FinishedItem[] {
  return finished.filter((f) => f.days > OUTLIER_FACTOR * p).sort((a, b) => b.days - a.days || a.closed - b.closed);
}

/** The "Time to finish" summary of the window: percentile, median, trend and outliers. */
export function timeToFinish(input: PaceInput): TimeToFinish {
  const data = cycleData(input);
  const { now, before } = windows(input);
  const enough = data.finished.length >= MIN_FINISHED;
  const p = enough ? data.p : null;
  const median = enough ? percentile(days(data.finished), 50) : null;
  let trend: CycleTrend | null = null;
  if (p !== null && before.length > 0) {
    const earlier = finishedIn(input, before).finished;
    const was = earlier.length >= MIN_FINISHED ? percentile(days(earlier), CYCLE_PERCENT) : null;
    const name = (i: number | undefined): string => (i === undefined ? '' : (input.model.columns[i]?.name ?? ''));
    if (was !== null) {
      trend = {
        before: was,
        now: p,
        direction: trendOf(was, p),
        sprints: before.length,
        from: name(before[0]),
        to: name(before[before.length - 1]),
      };
    }
  }
  return { ...data, p, sprints: now.length, median, trend, outliers: p === null ? [] : outliersOf(data.finished, p) };
}

/** A piece of the headline; `big` pieces are the numbers the summary card sets large. */
export interface TextPart {
  text: string;
  big?: boolean;
}

/**
 * The summary's headline: "85% of items finish within 6 working days of starting · median 5"; null
 * without a percentile.
 */
export function headlineParts(t: Pick<TimeToFinish, 'p' | 'median'>, unit: string): TextPart[] | null {
  if (t.p === null) return null;
  const word = `${unit}${t.p === 1 ? '' : 's'}`;
  return [
    { text: `${CYCLE_PERCENT}%`, big: true },
    { text: ' of items finish within ' },
    { text: formatNumber(t.p), big: true },
    { text: ` ${word} of starting` },
    ...(t.median === null ? [] : [{ text: ' · median ' }, { text: formatNumber(t.median), big: true }]),
  ];
}

/** "Too few finished items to say how long things take (3)." */
export const tooFewText = (n: number): string => `Too few finished items to say how long things take (${n}).`;

/** "Last 6 sprints: faster than before (8 → 6)." */
export function trendText(trend: CycleTrend, sprints: number): string {
  const f = formatNumber;
  const what =
    trend.direction === 'same'
      ? `about the same as before (${f(trend.now)})`
      : `${trend.direction} than before (${f(trend.before)} → ${f(trend.now)})`;
  return `Last ${plural(sprints, 'sprint')}: ${what}.`;
}

/** "Took much longer: " before the outliers. */
export const OUTLIERS_LEAD = 'Took much longer:';

/** "#12 Title (14 working days)". */
export const itemDays = (f: FinishedItem, unit: string): string =>
  `#${f.item.id} ${f.item.title} (${plural(f.days, unit)})`;

/** The summary in sentences, as the MCP server's `get_cycle_time` gives it. */
export function timeToFinishSentence(t: TimeToFinish, unit: string): string {
  const parts: string[] = [];
  const head = headlineParts(t, unit);
  if (head) parts.push(`${head.map((x) => x.text).join('')}.`);
  else {
    parts.push(tooFewText(t.finished.length));
    if (t.finished.length > 0) parts.push(`${t.finished.map((f) => itemDays(f, unit)).join(', ')}.`);
  }
  if (t.trend) parts.push(trendText(t.trend, t.sprints));
  if (t.outliers.length > 0) parts.push(`${OUTLIERS_LEAD} ${t.outliers.map((f) => itemDays(f, unit)).join(', ')}.`);
  return parts.join(' ');
}

/** The date fields the profile lacks, as phrases; empty when it has what is needed. */
export function missingFields(profile: Profile, needClosed: boolean): string[] {
  const out: string[] = [];
  if (!profile.fields.activated_date) out.push('an activated date field');
  if (needClosed && !profile.fields.closed_date) out.push('a closed date field');
  return out;
}

/**
 * The median cycle time (in working days with a team calendar, else in calendar days) of the
 * finished items of `cycleData` (same window, same filters), and how many items it
 * rests on; null when the profile lacks the date fields or no finished item has usable dates.
 */
export function medianCycleTime(input: PaceInput): { days: number; n: number } | null {
  if (missingFields(input.profile, true).length > 0) return null;
  const { finished } = cycleData(input);
  const days = percentile(
    finished.map((f) => f.days),
    50,
  );
  return days === null ? null : { days, n: finished.length };
}
