import { localDate, type CalendarDate } from './sprints';

// The one way the page writes dates: day, English month, and the year only when it is not the year of `ref`
// (the time of the data). Without `ref` the year is always written, for texts that are read later.
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export type DateRef = number | string;

const thisYear = (y: number, ref: DateRef | undefined): boolean =>
  ref !== undefined && new Date(ref).getFullYear() === y;

const dayOf = ({ m, d }: CalendarDate): string => `${d} ${MONTHS[m - 1] ?? ''}`;

export const partsOf = (t: Date): CalendarDate => ({ y: t.getFullYear(), m: t.getMonth() + 1, d: t.getDate() });

export function dayText(c: CalendarDate, ref?: DateRef): string {
  return thisYear(c.y, ref) ? dayOf(c) : `${dayOf(c)} ${c.y}`;
}

// A date field of the server: a date-only value keeps its written day.
export function dateText(iso: string | null | undefined, ref?: DateRef): string {
  const c = localDate(iso);
  return c === null ? (iso ? iso.slice(0, 10) : '') : dayText(c, ref);
}

export function rangeText(a: CalendarDate, b: CalendarDate, ref?: DateRef): string {
  if (a.y !== b.y) return `${dayText(a)}–${dayText(b)}`;
  if (a.m === b.m && a.d === b.d) return dayText(a, ref);
  return `${a.m === b.m ? a.d : dayOf(a)}–${dayText(b, ref)}`;
}

const two = (n: number): string => String(n).padStart(2, '0');

export const clockText = (t: Date): string => `${two(t.getHours())}:${two(t.getMinutes())}`;

export const exactText = (t: Date): string => `${dayText(partsOf(t))}, ${clockText(t)}`;
