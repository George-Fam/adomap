import type { MapColumn } from './mapModel';

export const DAY = 86_400_000;

export function time(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

export function hasDates(c: MapColumn): boolean {
  return c.path !== null && columnStart(c) !== null && columnEnd(c) !== null;
}

// Match bare YYYY-MM-DD or midnight with any offset so date-only fields keep their written day.
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.0+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

export interface CalendarDate {
  y: number;
  m: number;
  d: number;
}

// Keep bare dates and midnights as written; convert non-midnight instants (e.g. a target set at local midnight in another zone)
// in the viewer's time zone (known limit: a viewer west of the setter sees the day before).
export function localDate(iso: string | null | undefined): CalendarDate | null {
  const t = time(iso);
  if (t === null) return null;
  const m = DATE_ONLY.exec(iso as string);
  if (m) return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  const d = new Date(t);
  return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() };
}

function localDay(iso: string | null | undefined, days: number): number | null {
  const c = localDate(iso);
  return c === null ? null : new Date(c.y, c.m - 1, c.d + days).getTime();
}

// Compute day difference in UTC from local Y/M/D so DST transitions do not skew the count.
export function calendarDays(from: number, to: number): number {
  const a = new Date(from);
  const b = new Date(to);
  const utc = (d: Date): number => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((utc(b) - utc(a)) / DAY);
}

export function localDayStart(iso: string | null | undefined): number | null {
  return localDay(iso, 0);
}

export function localDayEnd(iso: string | null | undefined): number | null {
  return localDay(iso, 1);
}

export function columnStart(c: Pick<MapColumn, 'start'>): number | null {
  return localDayStart(c.start);
}

export function columnEnd(c: Pick<MapColumn, 'finish'>): number | null {
  return localDayEnd(c.finish);
}

// Keep tree order when dates already agree, including the positions of undated sprints.
export function dateOrder(columns: readonly MapColumn[]): number[] {
  const order = columns.map((_, i) => i);
  const dated = columns.flatMap((c, i) =>
    hasDates(c) ? [{ i, start: columnStart(c) ?? 0, end: columnEnd(c) ?? 0 }] : [],
  );
  const sorted = [...dated].sort((a, b) => a.start - b.start || a.end - b.end || a.i - b.i);
  if (sorted.every((c, k) => c.i === dated[k]?.i)) return order;
  const placed = new Set(sorted.map((c) => c.i));
  return [...placed, ...order.filter((i) => !placed.has(i))];
}

export function isCurrent(c: MapColumn, asOf: string): boolean {
  const s = columnStart(c);
  const e = columnEnd(c);
  const now = time(asOf);
  return hasDates(c) && s !== null && e !== null && now !== null && s <= now && now < e;
}

// Of two sprints running at asOf the earlier one is current, as in Azure DevOps, which calls the later one future.
export function currentIndex(columns: readonly MapColumn[], asOf: string): number {
  let best = -1;
  columns.forEach((c, i) => {
    if (isCurrent(c, asOf) && (best < 0 || byDate(c, columns[best] as MapColumn) < 0)) best = i;
  });
  return best;
}

function byDate(a: MapColumn, b: MapColumn): number {
  return (columnStart(a) ?? 0) - (columnStart(b) ?? 0) || (columnEnd(a) ?? 0) - (columnEnd(b) ?? 0);
}

export function isFinished(c: MapColumn, asOf: string): boolean {
  const e = columnEnd(c);
  const now = time(asOf);
  return e !== null && now !== null && now >= e;
}
