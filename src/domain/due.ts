import type { Iteration } from '../api/generated/Iteration';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapColumn } from './mapModel';
import { calendarDays, isFinished, localDayEnd, localDayStart } from './sprints';
import { anyItem, type ItemMaps } from './linkItems';
import { childrenIndex, descendantsIn, isDone } from './workspace';

// Includes sprint dates from other teams in the loaded data; the main team's columns come last so they win on path collisions.
export function sprintsByPath(
  columns: readonly MapColumn[],
  teams: ReadonlyArray<{ iterations: Iteration[] }> = [],
): Map<string, MapColumn> {
  const out = new Map<string, MapColumn>();
  for (const c of [...teams.flatMap((t) => t.iterations), ...columns]) if (c.path !== null) out.set(c.path, c);
  return out;
}

export function snapshotSprints(columns: readonly MapColumn[], snapshot: Snapshot): Map<string, MapColumn> {
  return sprintsByPath(columns, [...(snapshot.teams ?? []), ...(snapshot.forecast_teams ?? [])]);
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

// Shared lateness rule for Attention, Overview, Rollup and the MCP tools: open past its target; with no target, unknown.
// The Roadmap target marker, the critical path and the side panel's overdue mark still look at the target date only.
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

// Two rules that are still open with the maintainer: change them here and nowhere else.
export interface RiskRules {
  // Attention lists a risk inside one sprint although the item waited on has no target date of its own.
  attentionListsSameSprint: boolean;
  // A waiting item in no sprint is needed-by the earliest sprint of the open items inside it.
  neededByFromInside: boolean;
}
export const RISK_RULES: RiskRules = { attentionListsSameSprint: true, neededByFromInside: false };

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

export function inAttention(d: LinkDates, rules: RiskRules = RISK_RULES): d is Risk {
  return isRisk(d) && (rules.attentionListsSameSprint || !d.sameSprint);
}

export type LinkJudge = (pred: number, succ: number) => LinkDates | null;

// Judges one link by its two exact items, not by the cards around them; null when either is done or not loaded.
// The item is needed at the start of the sprint the waiting item is in, because work cannot start before it is there.
export function linkJudge(
  ctx: ItemMaps & { sprints: ReadonlyMap<string, MapColumn> },
  rules: RiskRules = RISK_RULES,
): LinkJudge {
  const { sprints } = ctx;
  let kids: Map<number, WorkItem[]> | null = null;
  const startOf = (it: WorkItem): { it: WorkItem; day: Day } => {
    const own = { it, day: sprintDay(it, sprints, 'start') };
    if (!rules.neededByFromInside || own.day.why !== 'noSprint') return own;
    kids ??= childrenIndex(ctx.byId.values());
    let first = own;
    for (const inside of descendantsIn(it.id, kids)) {
      const day = isDone(inside) ? own.day : sprintDay(inside, sprints, 'start');
      const [a, b] = [localDayStart(day.date), localDayStart(first.day.date)];
      if (a !== null && (b === null || a < b)) first = { it: inside, day };
    }
    return first;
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
