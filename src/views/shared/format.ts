/** Text formatting shared by the views. */
import { localDate } from '../../domain/sprints';

export { waveLabel } from '../../domain/tableModel';

/** "12 Mar" for the calendar date of `iso` (see `localDate`), or '' when `iso` is missing or invalid. */
export function shortDate(iso: string | null | undefined): string {
  const c = localDate(iso);
  if (c === null) return '';
  return new Date(Date.UTC(c.y, c.m - 1, c.d)).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

/**
 * A sprint's dates, short: the month written once when both days share it ("Sep 6 – 18" or
 * "6–18 Sep", by locale), else both ("Sep 29 – Oct 10"). One date when the other is missing; ''
 * without either.
 */
export function shortRange(start: string | null | undefined, finish: string | null | undefined): string {
  const a = localDate(start);
  const b = localDate(finish);
  if (a === null || b === null) return shortDate(start) || shortDate(finish);
  // Across years, formatRange would add both years: the axis shows them.
  if (a.y !== b.y) return `${shortDate(start)} – ${shortDate(finish)}`;
  const fmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return fmt.formatRange(new Date(Date.UTC(a.y, a.m - 1, a.d)), new Date(Date.UTC(b.y, b.m - 1, b.d)));
}

const ymd = (y: number, m: number, d: number): string =>
  `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/** The calendar date (`YYYY-MM-DD`, see `localDate`) of a date-only field, or `fallback` when it is missing. */
export function isoDay(iso: string | null | undefined, fallback = ''): string {
  const c = localDate(iso);
  if (c === null) return iso ? iso.slice(0, 10) : fallback;
  return ymd(c.y, c.m, c.d);
}

/** The local day (`YYYY-MM-DD`) of an event timestamp such as `changed` or `closed`. */
export function eventDay(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return iso ? iso.slice(0, 10) : '';
  const d = new Date(t);
  return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

const shortMonthFmt = new Intl.DateTimeFormat('en-US', { month: 'short' });

/** "3 Feb" (English short month) for a local Date. */
export function dayMonth(d: Date): string {
  return `${d.getDate()} ${shortMonthFmt.format(d)}`;
}

/** "1 card", "2 cards". */
export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}
