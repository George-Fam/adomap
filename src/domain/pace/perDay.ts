/**
 * Points completed and added per day under the sprint burndown (Pace panel, #101), from the same
 * points as the burndown: what changed between each point and the one before. No DOM.
 */
import type { BurndownPoint } from './burndown';

/** One day of the bars: the change from the point before to point `x`. */
export interface DayFlow {
  /** The burndown point it ends at (`x` 1 to the last); the bar spans `x - 1` to `x` on the axis. */
  x: number;
  /** Null while the point is not reached. */
  completed: number | null;
  added: number | null;
  /** As the burndown point: the day is not over (so far), a non-working day, the days folded into it. */
  sofar: boolean;
  off: boolean;
  folded: number;
}

/**
 * Story points of the cards completed, and of the cards that joined the sprint, at each point after
 * the start (a card added and completed the same day counts in both). A card's points are those it
 * has at the end of the day.
 */
export function perDayFlow(points: readonly BurndownPoint[]): DayFlow[] {
  const sum = (list: readonly { points: number }[]): number => list.reduce((a, m) => a + m.points, 0);
  return points
    .filter((p) => p.x > 0)
    .map((p) => ({
      x: p.x,
      completed: p.events ? sum(p.events.completed) : null,
      added: p.events ? sum(p.events.added) : null,
      sofar: p.sofar,
      off: p.off,
      folded: p.folded,
    }));
}

/** The day with the most points completed (the first one on a tie), or null when none was. */
export function busiestDay(flow: readonly DayFlow[]): DayFlow | null {
  let best: DayFlow | null = null;
  for (const d of flow) if ((d.completed ?? 0) > 0 && (d.completed ?? 0) > (best?.completed ?? 0)) best = d;
  return best;
}
