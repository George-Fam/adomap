/**
 * The cycle time chart's numbers (Pace panel): finished items of the last sprints with their
 * cycle time, and the percentile.
 */
import type { Profile } from '../../api/generated/Profile';
import type { TeamCalendar } from '../../api/generated/TeamCalendar';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workingDaysBetween } from '../calendar';
import { calendarDays, currentIndex, isFinished, time } from '../sprints';
import { sprintIndices } from '../sprintReview';
import type { PaceInput } from './input';
import { percentile } from './stats';

/** How many sprints the cycle time window spans at most: the finished ones and the running one. */
export const CYCLE_WINDOW = 6;
/** The percentile of the reference line. */
export const CYCLE_PERCENT = 85;

/** The unit of the charts: working days with a team calendar, calendar days without. */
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

/** The sprints (indices) of the rolling window: the last finished ones and the running one. */
function windowOf(input: PaceInput): number[] {
  const { model, asOf } = input;
  const dated = model.columns.some((c) => c.path !== null && c.start && c.finish);
  const now = currentIndex(model.columns, asOf);
  const past = sprintIndices(model.columns).filter((i) => {
    const c = model.columns[i];
    if (!c) return false;
    return dated ? isFinished(c, asOf) || i === now : i <= input.sprint;
  });
  return past.slice(-CYCLE_WINDOW);
}

/** Finished items of the window with their cycle time. */
export function cycleData(input: PaceInput): CycleData {
  const { model, calendar } = input;
  const win = windowOf(input);
  // Working days with a team calendar, calendar days without.
  const span = (from: number, to: number): number =>
    calendar ? workingDaysBetween(calendar, from, to) : calendarDays(from, to);
  const seen = new Set<number>();
  const finished: FinishedItem[] = [];
  let skippedFinished = 0;
  for (const i of win) {
    for (const g of model.groups) {
      for (const it of g.cells[i] ?? []) {
        if (it.state_category !== 'completed' || !input.visible(it.id) || seen.has(it.id)) continue;
        seen.add(it.id);
        const a = time(it.activated);
        const c = time(it.closed);
        if (a === null || c === null || c < a) skippedFinished += 1;
        else finished.push({ item: it, closed: c, days: span(a, c) });
      }
    }
  }
  const p = percentile(
    finished.map((f) => f.days),
    CYCLE_PERCENT,
  );
  const name = (i: number | undefined): string => (i === undefined ? '' : (model.columns[i]?.name ?? ''));
  return { finished, skippedFinished, from: name(win[0]), to: name(win[win.length - 1]), p };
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
 * finished items the cycle time chart draws (same window, same filters), and how many items it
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
