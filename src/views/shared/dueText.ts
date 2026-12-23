import type { WorkItem } from '../../api/generated/WorkItem';
import { dueCheck, targetOf, type Day, type Late, type NoDay } from '../../domain/due';
import type { MapColumn } from '../../domain/mapModel';
import { isDone } from '../../domain/workspace';
import { isoDay, plural } from './format';

export const CANNOT_ASSESS = 'Cannot assess';

export interface TargetText {
  day: Day;
  late: Late | null;
  text: string;
  source: string;
}

function missing({ why, sprint }: NoDay): string {
  if (why === 'noDates') return `No target date, and ${sprint} has no dates`;
  if (why === 'notLoaded') return `No target date, and the dates of ${sprint} are not loaded`;
  return 'No target date and no sprint';
}

// Null for a done item without a date: there is nothing left to assess.
export function targetText(it: WorkItem, sprints: ReadonlyMap<string, MapColumn>, asOf: string): TargetText | null {
  const day = targetOf(it, sprints);
  if (day.why !== null) return isDone(it) ? null : { day, late: null, text: CANNOT_ASSESS, source: missing(day) };
  const { late } = dueCheck(it, sprints, asOf);
  return {
    day,
    late,
    text: `${isoDay(day.date)}${late ? ` (${plural(late.days, 'day')} late)` : ''}`,
    source: day.sprint === null ? 'Target date field' : `No target date, so the end of ${day.sprint} is used`,
  };
}
