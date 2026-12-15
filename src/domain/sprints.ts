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
  return c.path !== null && time(c.start) !== null && time(c.finish) !== null;
}

/**
 * First instant after the sprint. A finish date is a whole day: the sprint runs to the end of it.
 * Null when the finish is unknown.
 */
export function columnEnd(c: Pick<MapColumn, 'finish'>): number | null {
  const f = time(c.finish);
  return f === null ? null : f + DAY;
}

/** Start <= asOf < end of the finish day. */
export function isCurrent(c: MapColumn, asOf: string): boolean {
  const s = time(c.start);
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
    const s = time(c.start);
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
