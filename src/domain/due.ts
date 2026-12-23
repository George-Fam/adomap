import type { Iteration } from '../api/generated/Iteration';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapColumn } from './mapModel';
import { calendarDays, isFinished, localDayEnd, localDayStart } from './sprints';
import { anyItem, type ItemMaps } from './linkItems';
import { byBacklog, childrenIndex, descendantsIn, isDone } from './workspace';

// Includes the sprint dates of other teams; the main team's columns come last so they win on path collisions.
export function sprintsByPath(
  columns: readonly MapColumn[],
  teams: ReadonlyArray<{ iterations: Iteration[] }> = [],
): Map<string, MapColumn> {
  const out = new Map<string, MapColumn>();
  for (const c of [...teams.flatMap((t) => t.iterations), ...columns]) if (c.path !== null) out.set(c.path, c);
  return out;
}

export function snapshotSprints(columns: readonly MapColumn[], snapshot: Snapshot): Map<string, MapColumn> {
  const project = { iterations: snapshot.project_iterations ?? [] };
  return sprintsByPath(columns, [project, ...(snapshot.teams ?? []), ...(snapshot.forecast_teams ?? [])]);
}

// A day taken from an item's own field (sprint null) or from its sprint; `why` says what is missing when there is none.
export type DatedDay = { date: string; sprint: string | null; why: null };
export type NoDay = { date: null; sprint: string | null; why: 'noSprint' | 'noDates' | 'notLoaded' };
export type Day = DatedDay | NoDay;

function sprintDay(it: WorkItem, sprints: ReadonlyMap<string, MapColumn>, edge: 'start' | 'finish'): Day {
  const own = sprints.get(it.iteration);
  const date = own?.[edge] ?? null;
  // The first part of an iteration path is the project itself: an item there is in no sprint.
  const sprint = own?.name ?? it.iteration.split('\\').slice(1).pop() ?? null;
  if (date !== null && localDayStart(date) !== null) return { date, sprint, why: null };
  return { date: null, sprint, why: own ? 'noDates' : sprint === null ? 'noSprint' : 'notLoaded' };
}

export function targetOf(it: WorkItem, sprints: ReadonlyMap<string, MapColumn>): Day {
  if (it.target !== null && localDayStart(it.target) !== null) return { date: it.target, sprint: null, why: null };
  return sprintDay(it, sprints, 'finish');
}

export interface Late {
  days: number;
  due: string;
  // Sprint whose end is the due date; null when the item's target date decides.
  sprint: string | null;
}

export interface DueCheck {
  late: Late | null;
  leftIn: string | null;
  known: boolean;
}

// Shared lateness rule for every view and the MCP tools: open past its target; with no target, unknown.
// Only the critical path and the MCP rule lateTarget still look at the target date field alone.
export function dueCheck(it: WorkItem, sprints: ReadonlyMap<string, MapColumn>, asOf: string): DueCheck {
  if (isDone(it)) return { late: null, leftIn: null, known: true };
  const own = sprints.get(it.iteration);
  const leftIn = own && isFinished(own, asOf) ? own.name : null;
  const { date: due, sprint } = targetOf(it, sprints);
  const end = localDayEnd(due);
  if (due === null || end === null) return { late: null, leftIn, known: false };
  const now = Date.parse(asOf);
  return { late: end <= now ? { days: calendarDays(end - 1, now), due, sprint } : null, leftIn, known: true };
}

export function lateCheck(sprints: ReadonlyMap<string, MapColumn>, asOf: string): (it: WorkItem) => boolean {
  return (it) => dueCheck(it, sprints, asOf).late !== null;
}

export interface LinkDates {
  pred: number;
  succ: number;
  // Whose sprint gives the needed-by date: the waiting item itself, or an open item inside it.
  planned: number;
  neededBy: Day;
  target: Day;
  // Days from the needed-by date to the target: above 0 is a dependency risk, null means one of the two is missing.
  days: number | null;
  // Both dates are the two ends of one sprint, which is the planning conflict "Same sprint" again.
  sameSprint: boolean;
}

export type Risk = LinkDates & { neededBy: DatedDay; target: DatedDay; days: number };

export function isRisk(d: LinkDates): d is Risk {
  return d.days !== null && d.days > 0;
}

// Work planned in one sprint is common and the Roadmap already calls it "Same sprint": Attention lists it only when
// the item waited on has a target date of its own.
export function inAttention(d: LinkDates): d is Risk {
  return isRisk(d) && !d.sameSprint;
}

export type LinkJudge = (pred: number, succ: number) => LinkDates | null;

// Judges one link by its two exact items, not by the cards around them; null when either is done or not loaded.
// The item is needed at the start of the sprint the waiting item is in, because work cannot start before it is there.
export function linkJudge(ctx: ItemMaps & { sprints: ReadonlyMap<string, MapColumn> }): LinkJudge {
  const { sprints } = ctx;
  let kids: Map<number, WorkItem[]> | null = null;
  const startOf = (it: WorkItem): { it: WorkItem; day: Day } => {
    const own = { it, day: sprintDay(it, sprints, 'start') };
    if (own.day.why === null || own.day.why === 'notLoaded') return own;
    kids ??= childrenIndex(ctx.byId.values());
    const inside = descendantsIn(it.id, kids)
      .filter((k) => !isDone(k))
      .sort(byBacklog)
      .map((k) => ({ it: k, day: sprintDay(k, sprints, 'start') }));
    const missing = (why: NoDay['why']) => inside.find((k) => k.day.why === why);
    // Dates that are not loaded could still show a risk, so they are said before "no sprint" or "no dates".
    if (own.day.why === 'noDates') return missing('notLoaded') ?? own;
    // A feature often has no sprint while the work inside it does: it is needed when the first of that work starts.
    const startsAt = (k: { day: Day }): number => localDayStart(k.day.date) ?? Infinity;
    const first = Math.min(...inside.map(startsAt));
    const dated = first === Infinity ? undefined : inside.find((k) => startsAt(k) === first);
    return dated ?? missing('notLoaded') ?? missing('noDates') ?? own;
  };
  return (predId, succId) => {
    const [pred, succ] = [anyItem(ctx, predId), anyItem(ctx, succId)];
    if (!pred || !succ || isDone(pred) || isDone(succ)) return null;
    const { it: planned, day: neededBy } = startOf(succ);
    const target = targetOf(pred, sprints);
    const [from, to] = [localDayStart(neededBy.date), localDayStart(target.date)];
    return {
      pred: predId,
      succ: succId,
      planned: planned.id,
      neededBy,
      target,
      days: from === null || to === null ? null : calendarDays(from, to),
      sameSprint: target.sprint !== null && pred.iteration === planned.iteration,
    };
  };
}
