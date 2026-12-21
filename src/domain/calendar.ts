import type { TeamCalendar } from '../api/generated/TeamCalendar';
import type { Weekday } from '../api/generated/Weekday';
import { calendarDays } from './sprints';

// Sunday-first to match Date.getDay() indexing.
const WEEKDAYS: readonly Weekday[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function isoDay(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).padStart(4, '0')}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Without a calendar from the server, treat every day as a working day rather than assuming Mon-Fri.
export function isWorkingDay(cal: TeamCalendar | null, d: Date): boolean {
  if (!cal) return true;
  const weekday = WEEKDAYS[d.getDay()];
  if (weekday === undefined || !cal.working_days.includes(weekday)) return false;
  const day = isoDay(d);
  return !cal.days_off.some((r) => r.start <= day && day <= r.end);
}

export function workingDaysBetween(cal: TeamCalendar | null, from: number, to: number): number {
  const n = calendarDays(from, to);
  const f = new Date(from);
  let count = 0;
  for (let k = 0; k < n; k++) {
    if (isWorkingDay(cal, new Date(f.getFullYear(), f.getMonth(), f.getDate() + k))) count++;
  }
  return count;
}

export function workingFlags(cal: TeamCalendar | null, bounds: readonly Date[]): boolean[] {
  return bounds.slice(0, -1).map((d) => isWorkingDay(cal, d));
}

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

export interface WorkingEnd {
  day: number;
  boundary: number;
}

// Non-working days fold into the boundary before the next working day, so changes on days off
// count at the end of the preceding working day.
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
