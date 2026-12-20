/** The velocity chart's numbers (Pace panel), from the Sprint view's own model. */
import { currentIndex } from '../sprints';
import { recentAverage, sprintIndices, summarize, velocities, type Summary } from '../sprintReview';
import type { PaceInput } from './input';

/** How many finished sprints the chart shows at most. */
export const VELOCITY_SPRINTS = 8;

export interface VelocityEntry {
  index: number;
  name: string;
  value: number;
  /** The running sprint, done so far. */
  running: boolean;
}

export interface VelocityData {
  entries: VelocityEntry[];
  /** Mean of the last 3 sprints finished before the selected one, as the Sprint view's plan line computes it. */
  average: { value: number; n: number } | null;
}

/** Each sprint's summary, over the cards the Sprint view's filters show. */
export function sprintSummaries(input: PaceInput): Map<number, Summary> {
  const { model, profile } = input;
  const perSprint = new Map<number, Summary>();
  for (const i of sprintIndices(model.columns)) {
    const items = model.groups.flatMap((g) => g.cells[i] ?? []).filter((it) => input.visible(it.id));
    perSprint.set(i, summarize(items, model.columns[i]?.finish ?? null, profile));
  }
  return perSprint;
}

/** The finished sprints (last `last`) and the running one, in column order. */
export function velocityData(input: PaceInput, last = VELOCITY_SPRINTS): VelocityData {
  const { model, asOf } = input;
  const perSprint = sprintSummaries(input);
  const all = velocities(model.columns, perSprint, asOf, input.sprint, input.usePoints);
  const before = all.filter((v) => v.index < input.sprint).map((v) => v.value);
  const value = recentAverage(before);
  const average = value === null ? null : { value, n: Math.min(3, before.length) };
  const done = all.slice(-last).map((v): VelocityEntry => ({ ...v, running: false }));
  const now = currentIndex(model.columns, asOf);
  const col = model.columns[now];
  if (col?.path != null && !done.some((d) => d.index === now)) {
    const d = perSprint.get(now)?.done;
    done.push({ index: now, name: col.name, value: d ? (input.usePoints ? d.points : d.count) : 0, running: true });
  }
  return { entries: done, average };
}
