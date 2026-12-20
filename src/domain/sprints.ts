import type { MapColumn } from './mapModel';

export const DAY = 86_400_000;

/** Milliseconds of an ISO date, or null when absent or invalid. */
export function time(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/** A real iteration with a valid start and finish. */
export function hasDates(c: MapColumn): boolean {
  return c.path !== null && columnStart(c) !== null && columnEnd(c) !== null;
}

/** A bare date, or a midnight with any offset: the date part is the intended day. */
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.0+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** A calendar date; `m` is 1-12. */
export interface CalendarDate {
  y: number;
  m: number;
  d: number;
}

/**
 * The calendar date of a date-only field (target, iteration dates). At midnight in any offset, or
 * a bare date, the date part as written: `2026-01-15T00:00:00Z` is 15 January, never converted.
 * Any other instant (a target date a user set as their local midnight, say `2026-01-14T23:00:00Z`
 * for 15 January in UTC+1) is the date in the viewer's own time zone. Known limit: a viewer west
 * of the setter then sees the day before. Null when absent or invalid.
 */
export function localDate(iso: string | null | undefined): CalendarDate | null {
  const t = time(iso);
  if (t === null) return null;
  const m = DATE_ONLY.exec(iso as string);
  if (m) return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  const d = new Date(t);
  return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() };
}

/** Local midnight that starts the calendar date of `iso` (see `localDate`), plus `days`. */
function localDay(iso: string | null | undefined, days: number): number | null {
  const c = localDate(iso);
  return c === null ? null : new Date(c.y, c.m - 1, c.d + days).getTime();
}

/** Whole calendar days from the local date of `from` to the local date of `to`, across DST changes. */
export function calendarDays(from: number, to: number): number {
  const a = new Date(from);
  const b = new Date(to);
  const utc = (d: Date): number => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((utc(b) - utc(a)) / DAY);
}

/** Start of the local day of a date such as a target date, or null when absent or invalid. */
export function localDayStart(iso: string | null | undefined): number | null {
  return localDay(iso, 0);
}

/** First instant after the local day of a date, or null when absent or invalid. */
export function localDayEnd(iso: string | null | undefined): number | null {
  return localDay(iso, 1);
}

/** First instant of the sprint: the start of its start date as a local day. Null when the start is unknown. */
export function columnStart(c: Pick<MapColumn, 'start'>): number | null {
  return localDayStart(c.start);
}

/**
 * First instant after the sprint. A finish date is a whole local day: the sprint runs to the
 * next local midnight. Null when the finish is unknown.
 */
export function columnEnd(c: Pick<MapColumn, 'finish'>): number | null {
  return localDayEnd(c.finish);
}

/** Start <= asOf < end of the finish day. */
export function isCurrent(c: MapColumn, asOf: string): boolean {
  const s = columnStart(c);
  const e = columnEnd(c);
  const now = time(asOf);
  return hasDates(c) && s !== null && e !== null && now !== null && s <= now && now < e;
}

/**
 * Index of the current sprint, or -1. When finish and start dates touch, two sprints
 * contain `asOf`: the one that started most recently is current.
 */
export function currentIndex(columns: readonly MapColumn[], asOf: string): number {
  let best = -1;
  let bestStart = -Infinity;
  columns.forEach((c, i) => {
    const s = columnStart(c);
    if (s !== null && isCurrent(c, asOf) && s > bestStart) {
      best = i;
      bestStart = s;
    }
  });
  return best;
}

/** True once the sprint's finish day is over. Unknown finish: not finished. */
export function isFinished(c: MapColumn, asOf: string): boolean {
  const e = columnEnd(c);
  const now = time(asOf);
  return e !== null && now !== null && now >= e;
}
