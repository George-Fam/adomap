import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workingDaysBetween } from '../calendar';
import { calendarDays, currentIndex, isFinished, time } from '../sprints';
import { sprintIndices } from '../sprintReview';
import type { PaceInput } from './input';
import { formatNumber, percentile, plural } from './stats';

export const CYCLE_WINDOW = 6;
export const CYCLE_PERCENT = 85;
// Below 5 items, nearest-rank 85th percentile reduces to one or two items' anecdote.
export const MIN_FINISHED = 5;
// Tukey's 1.5 fence over p85 so outliers do not just repeat the slowest 15%.
export const OUTLIER_FACTOR = 1.5;
// Over 6 typical sprints (10-40 items), one item crossing p85 shifts it by ~20%, so smaller changes are noise.
export const TREND_TOLERANCE = 0.2;

export const cycleUnit = (calendar: TeamCalendar | null): string => (calendar ? 'working day' : 'day');

export interface FinishedItem {
  item: WorkItem;
  closed: number;
  days: number;
}

export interface CycleData {
  finished: FinishedItem[];
  skippedFinished: number;
  from: string;
  to: string;
  p: number | null;
}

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

function finishedIn(input: PaceInput, win: readonly number[]): { finished: FinishedItem[]; skipped: number } {
  const { model, calendar } = input;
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

export function cycleData(input: PaceInput): CycleData {
  const { model } = input;
  const win = windows(input).now;
  const { finished, skipped } = finishedIn(input, win);
  const p = percentile(days(finished), CYCLE_PERCENT);
  const name = (i: number | undefined): string => (i === undefined ? '' : (model.columns[i]?.name ?? ''));
  return { finished, skippedFinished: skipped, from: name(win[0]), to: name(win[win.length - 1]), p };
}

export type TrendDirection = 'same' | 'faster' | 'slower';

export interface CycleTrend {
  before: number;
  now: number;
  direction: TrendDirection;
  sprints: number;
  from: string;
  to: string;
}

export interface TimeToFinish extends CycleData {
  sprints: number;
  median: number | null;
  trend: CycleTrend | null;
  outliers: FinishedItem[];
}

export function trendOf(before: number, now: number): TrendDirection {
  if (Math.abs(now - before) <= Math.max(1, TREND_TOLERANCE * before)) return 'same';
  return now < before ? 'faster' : 'slower';
}

export function outliersOf(finished: readonly FinishedItem[], p: number): FinishedItem[] {
  return finished.filter((f) => f.days > OUTLIER_FACTOR * p).sort((a, b) => b.days - a.days || a.closed - b.closed);
}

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

export interface TextPart {
  text: string;
  big?: boolean;
}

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

export const tooFewText = (n: number): string => `Too few finished items to say how long things take (${n}).`;

export function trendText(trend: CycleTrend, sprints: number): string {
  const f = formatNumber;
  const what =
    trend.direction === 'same'
      ? `about the same as before (${f(trend.now)})`
      : `${trend.direction} than before (${f(trend.before)} → ${f(trend.now)})`;
  return `Last ${plural(sprints, 'sprint')}: ${what}.`;
}

export const OUTLIERS_LEAD = 'Took much longer:';

export const itemDays = (f: FinishedItem, unit: string): string =>
  `#${f.item.id} ${f.item.title} (${plural(f.days, unit)})`;

// Keep sentence format in sync with the MCP server's get_cycle_time output.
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

export function missingFields(profile: Profile, needClosed: boolean): string[] {
  const out: string[] = [];
  if (!profile.fields.activated_date) out.push('an activated date field');
  if (needClosed && !profile.fields.closed_date) out.push('a closed date field');
  return out;
}

export function medianCycleTime(input: PaceInput): { days: number; n: number } | null {
  if (missingFields(input.profile, true).length > 0) return null;
  const { finished } = cycleData(input);
  const days = percentile(
    finished.map((f) => f.days),
    50,
  );
  return days === null ? null : { days, n: finished.length };
}
