import type { TeamCalendar } from '../api/generated/TeamCalendar';
import type { Weekday } from '../api/generated/Weekday';
import { calendarDays } from './sprints';

/** Sunday first, as `Date.getDay()` numbers them. */
const WEEKDAYS: readonly Weekday[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** `YYYY-MM-DD` of the local calendar date of `d`. */
export function isoDay(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).padStart(4, '0')}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Whether the local calendar date of `d` is a working day: one of the team's working days of the
 * week and outside its team days off (whole dates, both ends included, compared as written). Without
 * a calendar (the server gave none) every day is a working day: nothing is assumed.
 */
export function isWorkingDay(cal: TeamCalendar | null, d: Date): boolean {
  if (!cal) return true;
  const weekday = WEEKDAYS[d.getDay()];
  if (weekday === undefined || !cal.working_days.includes(weekday)) return false;
  const day = isoDay(d);
  return !cal.days_off.some((r) => r.start <= day && day <= r.end);
}

/**
 * Working days among the local dates from the one of `from` (included) to the one of `to`
 * (excluded), both in ms: `calendarDays(from, to)` counting working days only.
 */
export function workingDaysBetween(cal: TeamCalendar | null, from: number, to: number): number {
  const n = calendarDays(from, to);
  const f = new Date(from);
  let count = 0;
  for (let k = 0; k < n; k++) {
    if (isWorkingDay(cal, new Date(f.getFullYear(), f.getMonth(), f.getDate() + k))) count++;
  }
  return count;
}

/**
 * Per day of a run of days, whether it is a working day. `bounds` are the day boundaries (local
 * midnights, one more than the days): day `k` runs from `bounds[k]` to `bounds[k + 1]`.
 */
export function workingFlags(cal: TeamCalendar | null, bounds: readonly Date[]): boolean[] {
  return bounds.slice(0, -1).map((d) => isWorkingDay(cal, d));
}

/**
 * The share of the work an ideal line still has left at each boundary (`working.length + 1` values,
 * from 1 to 0): it goes down evenly over the working days and stays flat over the others. With no
 * working day at all, evenly over every day.
 */
export function idealShares(working: readonly boolean[]): number[] {
  const total = working.filter(Boolean).length;
  const out = [1];
  let done = 0;
  working.forEach((w, k) => {
    if (total === 0) {
      out.push(1 - (k + 1) / working.length);
      return;
    }
    if (w) done++;
    out.push(1 - done / total);
  });
  return out;
}

/** A boundary of the working-days-only axis: the end of a working day and of the days off after it. */
export interface WorkingEnd {
  /** The working day (an index into the days). */
  day: number;
  /** The boundary its point uses: after the working day and the non-working days that follow it. */
  boundary: number;
}

/**
 * The working-days-only axis of a run of days: non-working days are taken out, so each one folds
 * into the boundary before the next working day. `start` is the boundary of the first point: the
 * start of the first working day (after any non-working days at the start). Each working day ends at
 * the start of the next working day (or at the last boundary), so what changed on a non-working day
 * counts at the end of the working day before it, which on this axis is also the start of the next.
 * Null when no day is a working day.
 */
export function workingAxis(working: readonly boolean[]): { start: number; ends: WorkingEnd[] } | null {
  const start = working.indexOf(true);
  if (start < 0) return null;
  const ends: WorkingEnd[] = [];
  working.forEach((w, day) => {
    if (!w) return;
    let boundary = day + 1;
    while (boundary < working.length && !working[boundary]) boundary++;
    ends.push({ day, boundary });
  });
  return { start, ends };
}
