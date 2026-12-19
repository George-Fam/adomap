/** Text formatting shared by the views. */
import { localDate } from '../../domain/sprints';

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

/** The calendar date (`YYYY-MM-DD`, see `localDate`) of an ISO 8601 string, or `fallback` when it is missing. */
export function isoDay(iso: string | null | undefined, fallback = ''): string {
  const c = localDate(iso);
  if (c === null) return iso ? iso.slice(0, 10) : fallback;
  const p = (n: number, w: number): string => String(n).padStart(w, '0');
  return `${p(c.y, 4)}-${p(c.m, 2)}-${p(c.d, 2)}`;
}

/** "1 card", "2 cards". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Short label of a card's dependency wave: `W1`, `Cycle` (on a cycle) or `After cycle` (behind one). */
export function waveLabel(r: { wave: number | null; inCycle: boolean }): string {
  if (r.wave !== null) return `W${r.wave + 1}`;
  return r.inCycle ? 'Cycle' : 'After cycle';
}
