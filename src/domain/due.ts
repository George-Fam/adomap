import type { Iteration } from '../api/generated/Iteration';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapColumn } from './mapModel';
import { calendarDays, isFinished, localDayEnd } from './sprints';
import { isDone } from './workspace';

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

// Shared lateness rule for Attention, Overview, Blockers, Rollup and the MCP tools.
// A target date decides alone; without one, the end of the item's own sprint decides; with neither, lateness is unknown.
// The Roadmap target marker, the critical path and the side panel's overdue mark still look at the target date only.
export function dueCheck(it: WorkItem, sprints: ReadonlyMap<string, MapColumn>, asOf: string): DueCheck {
  if (isDone(it)) return { late: null, leftIn: null, known: true };
  const own = sprints.get(it.iteration);
  const leftIn = own && isFinished(own, asOf) ? own.name : null;
  const byTarget = localDayEnd(it.target) !== null;
  const due = byTarget ? it.target : (own?.finish ?? null);
  const end = localDayEnd(due);
  if (due === null || end === null) return { late: null, leftIn, known: false };
  const now = Date.parse(asOf);
  const late = end <= now ? { days: calendarDays(end - 1, now), due, sprint: byTarget ? null : leftIn } : null;
  return { late, leftIn, known: true };
}

export function lateCheck(sprints: ReadonlyMap<string, MapColumn>, asOf: string): (it: WorkItem) => boolean {
  return (it) => dueCheck(it, sprints, asOf).late !== null;
}
