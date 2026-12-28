import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { waitingNow } from '../../domain/linkItems';
import { countedLevel } from '../../domain/pace/points';
import type { TeamUnits } from '../../domain/pace/teamUnit';
import { unitOf, type BurndownUnit } from '../../domain/pace/unit';
import { shownSprint } from '../../domain/currentSprint';
import { summarize, type Summary } from '../../domain/sprintReview';
import { heldCount, heldUp as heldRows, worstHeld, type WorstHeld } from '../../views/blockers/model';
import type { ViewContext } from '../../views/contract';
import { mapOptionsFor, viewContext } from '../../views/context';

export interface WidgetView {
  ctx: ViewContext;
  usePoints: boolean;
  unit: BurndownUnit;
}

// The widgets show one level: the counted one, as the summary of the Sprint view.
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
  const level = countedLevel(ctx);
  if (level === ctx.model.cardLevel) return { ctx, usePoints, unit };
  return {
    ctx: viewContext(snapshot, profile, fetchedAt, { ...options, cardLevel: level }, wholeProject, teamUnits),
    usePoints,
    unit,
  };
}

export function cardsIn(ctx: ViewContext, col: number): WorkItem[] {
  return ctx.model.groups.flatMap((g) => g.cells[col] ?? []);
}

export function sprintSummary(view: WidgetView): { sprint: number; summary: Summary } | null {
  const sprint = shownSprint(view.ctx);
  if (sprint === null) return null;
  const { ctx } = view;
  const finish = ctx.model.columns[sprint]?.finish ?? null;
  return {
    sprint,
    summary: summarize(cardsIn(ctx, sprint), finish, ctx.profile, waitingNow(ctx.openItemLinks, ctx.profile)),
  };
}

export interface HeldUp {
  hasBlocked: boolean;
  hasDeps: boolean;
  count: number;
  both: number;
  blocked: number;
  deps: number;
  worst: WorstHeld | null;
}

export function heldUp(ctx: ViewContext): HeldUp {
  const held = heldRows(ctx);
  const { hasBlocked, hasDeps, blocked, open } = held;
  return {
    hasBlocked,
    hasDeps,
    ...heldCount(held),
    blocked: blocked.length,
    deps: open.length,
    worst: worstHeld(held),
  };
}
