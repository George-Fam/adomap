import type { BurndownPoint } from './burndown';

export interface DayFlow {
  x: number;
  completed: number | null;
  added: number | null;
  sofar: boolean;
  off: boolean;
  folded: number;
}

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

export function busiestDay(flow: readonly DayFlow[]): DayFlow | null {
  let best: DayFlow | null = null;
  for (const d of flow) if ((d.completed ?? 0) > 0 && (d.completed ?? 0) > (best?.completed ?? 0)) best = d;
  return best;
}
