import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { pointedBelow } from '../../domain/pace/points';
import type { TeamUnits } from '../../domain/pace/teamUnit';
import { unitOf, type BurndownUnit } from '../../domain/pace/unit';
import { defaultSprint, summarize, type Summary } from '../../domain/sprintReview';
import { isDone } from '../../domain/workspace';
import { heldUp as heldRows } from '../../views/blockers/model';
import type { ViewContext } from '../../views/contract';
import { mapOptionsFor, viewContext } from '../../views/context';

export interface WidgetView {
  ctx: ViewContext;
  usePoints: boolean;
  unit: BurndownUnit;
}

// Fall back to a pointed level below when default cards have no story points, matching Sprint view.
export function widgetView(
  snapshot: Snapshot,
  profile: Profile,
  fetchedAt: number | null,
  wholeProject: boolean,
  teamUnits?: TeamUnits,
): WidgetView {
  const usePoints = profile.fields.points !== null;
  const options = mapOptionsFor(snapshot, profile);
  const ctx = viewContext(snapshot, profile, fetchedAt, options, wholeProject, teamUnits);
  const unit = unitOf({ usePoints, units: ctx.units, team: ctx.team, teams: ctx.forecastTeams });
  const level = usePoints ? pointedBelow(profile, ctx.model, snapshot.items) : null;
  if (level === null) return { ctx, usePoints, unit };
  return {
    ctx: viewContext(snapshot, profile, fetchedAt, { ...options, cardLevel: level }, wholeProject, teamUnits),
    usePoints,
    unit,
  };
}

export function cardsIn(ctx: ViewContext, col: number): WorkItem[] {
  return ctx.model.groups.flatMap((g) => g.cells[col] ?? []);
}

export function currentSprint(ctx: ViewContext): number | null {
  const open = ctx.model.columns.map((_, i) => cardsIn(ctx, i).some((it) => !isDone(it)));
  return defaultSprint(ctx.model.columns, ctx.asOf, open);
}

export function sprintSummary(view: WidgetView): { sprint: number; summary: Summary } | null {
  const sprint = currentSprint(view.ctx);
  if (sprint === null) return null;
  const col = view.ctx.model.columns[sprint];
  return { sprint, summary: summarize(cardsIn(view.ctx, sprint), col?.finish ?? null, view.ctx.profile) };
}

export interface Worst {
  item: WorkItem;
  kind: 'blocked' | 'dependency';
  age: number | null;
  holds: number;
}

export interface HeldUp {
  hasBlocked: boolean;
  hasDeps: boolean;
  blocked: number;
  deps: number;
  worst: Worst | null;
}

export function heldUp(ctx: ViewContext): HeldUp {
  const { hasBlocked, hasDeps, blocked, open: deps } = heldRows(ctx);
  const all: Worst[] = [
    ...blocked.map((r) => ({ item: r.item, kind: 'blocked' as const, age: r.age, holds: r.holdsUp })),
    ...deps.map((r) => ({ item: r.item, kind: 'dependency' as const, age: r.age, holds: r.affects })),
  ];
  const worst =
    all.sort((a, b) => b.holds - a.holds || (b.age ?? -1) - (a.age ?? -1) || a.item.id - b.item.id)[0] ?? null;
  return { hasBlocked, hasDeps, blocked: blocked.length, deps: deps.length, worst };
}
