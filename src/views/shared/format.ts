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

/** "1 card", "2 cards". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
