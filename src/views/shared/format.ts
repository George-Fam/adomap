import { dateText, MONTHS, rangeText, type DateRef } from '../../domain/dates';
import { localDate } from '../../domain/sprints';

export { waveLabel } from '../../domain/tableModel';

export const shortDate = dateText;

// `missing` stands for an end without a date. Without it, the other end is written alone.
export function shortRange(
  start: string | null | undefined,
  finish: string | null | undefined,
  ref: DateRef,
  missing?: string,
): string {
  const a = localDate(start);
  const b = localDate(finish);
  if (a !== null && b !== null) return rangeText(a, b, ref);
  const [from, to] = [dateText(start, ref), dateText(finish, ref)];
  return missing === undefined ? from || to : `${from || missing}–${to || missing}`;
}

const ymd = (y: number, m: number, d: number): string =>
  `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

export function isoDay(iso: string | null | undefined, fallback = ''): string {
  const c = localDate(iso);
  if (c === null) return iso ? iso.slice(0, 10) : fallback;
  return ymd(c.y, c.m, c.d);
}

// The local day of an instant, with no midnight rule: ISO for MCP, written out for the screen.
export function eventDay(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return iso ? iso.slice(0, 10) : '';
  const d = new Date(t);
  return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

export function shortEventDay(iso: string | null | undefined, ref: DateRef): string {
  return dateText(eventDay(iso), ref);
}

export function dayMonth(d: Date): string {
  return `${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}`;
}

export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}
