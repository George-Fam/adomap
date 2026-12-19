import type { MapColumn } from './mapModel';

const DAY = 86_400_000;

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

const DATE_PART = /^(\d{4})-(\d{2})-(\d{2})/;

/**
 * Local midnight that starts the date part of `iso`, plus `days`. The date is taken as written
 * (`2026-01-15T00:00:00Z` is 15 January, never converted), then read as a day in the user's own
 * time zone. Without a date part, the instant itself plus `days` days. Null when absent or invalid.
 */
function localDay(iso: string | null | undefined, days: number): number | null {
  const t = time(iso);
  if (t === null) return null;
  const m = DATE_PART.exec(iso as string);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days).getTime() : t + days * DAY;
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
