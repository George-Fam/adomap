import type { WorkItem } from '../../api/generated/WorkItem';
import { dueCheck, isRisk, targetOf, type Day, type Late, type LinkDates, type NoDay } from '../../domain/due';
import type { MapColumn } from '../../domain/mapModel';
import { isDone } from '../../domain/workspace';
import { isoDay, plural, shortDate } from './format';

const CANNOT_ASSESS = 'Cannot assess';

export interface TargetText {
  day: Day;
  late: Late | null;
  text: string;
  source: string;
}

const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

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
    text: `${shortDate(day.date, asOf)}${late ? ` (${plural(late.days, 'day')} late)` : ''}`,
    source: day.sprint === null ? 'Target date field' : `No target date, so the end of ${day.sprint} is used`,
  };
}

function noNeededBy({ why, sprint }: NoDay, name: string): string {
  if (why === 'noDates') return `${name} is in ${sprint}, which has no dates`;
  if (why === 'notLoaded') return `the dates of ${sprint}, the sprint of ${name}, are not loaded`;
  return `${name} has no sprint`;
}

const plannedName = ({ succ, planned }: LinkDates): string =>
  planned === succ ? `#${succ}` : `#${planned} inside #${succ}`;

// Null when the target is not after the needed-by date. That is not said as good news: the item can still be late.
// Without `shownAt` the dates stay ISO, as MCP answers keep them.
export function linkText(d: LinkDates, whose: string, shownAt?: string): string | null {
  const { neededBy, target } = d;
  const on = (iso: string): string => (shownAt === undefined ? isoDay(iso) : shortDate(iso, shownAt));
  if (neededBy.why !== null) {
    const text = `No date to compare: ${noNeededBy(neededBy, plannedName(d))}.`;
    // Dates that exist but are not loaded could still show a risk, so nothing is ruled out then.
    return neededBy.why === 'notLoaded' ? text : `${text} This is an order to keep, not a late dependency.`;
  }
  const needed = `Needed by ${on(neededBy.date)}, start of ${neededBy.sprint}, when ${plannedName(d)} is planned.`;
  if (target.why !== null) return `${needed} ${whose} target cannot be assessed: ${lower(missing(target))}.`;
  if (!isRisk(d)) return null;
  const source = target.sprint === null ? 'target date field' : `no target date, end of ${target.sprint}`;
  return `${needed} ${whose} target is ${on(target.date)} (${source}), ${plural(d.days, 'day')} after that.`;
}
