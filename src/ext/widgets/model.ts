import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { pointedBelow } from '../../domain/pace/points';
import { defaultSprint, summarize, type Summary } from '../../domain/sprintReview';
import { cardRows, isDone, tellsBlocked } from '../../domain/workspace';
import { blockedRows, dependencyRows } from '../../views/blockers/model';
import type { ViewContext } from '../../views/contract';
import { mapOptionsFor, viewContext } from '../../views/context';

export interface WidgetView {
  ctx: ViewContext;
  usePoints: boolean;
  pointedLevel: number | null;
}

// Fall back to a pointed level below when default cards have no story points, matching Sprint view.
export function widgetView(snapshot: Snapshot, profile: Profile, fetchedAt: number | null): WidgetView {
  const usePoints = profile.fields.points !== null;
  const options = mapOptionsFor(snapshot, profile);
  const ctx = viewContext(snapshot, profile, fetchedAt, options);
  const level = usePoints ? pointedBelow(profile, ctx.model, snapshot.items) : null;
  if (level === null) return { ctx, usePoints, pointedLevel: null };
  return {
    ctx: viewContext(snapshot, profile, fetchedAt, { ...options, cardLevel: level }),
    usePoints,
    pointedLevel: level,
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
  const cardIds = new Set(cardRows(ctx.model).map((r) => r.item.id));
  const inp = { byId: ctx.byId, profile: ctx.profile, links: ctx.links, sprints: ctx.sprints, asOf: ctx.asOf, cardIds };
  const hasBlocked = tellsBlocked(ctx.profile);
  const hasDeps = ctx.profile.dependency_types.length > 0;
  const blocked = hasBlocked ? blockedRows(inp) : [];
  const deps = hasDeps ? dependencyRows(inp).open : [];
  const all: Worst[] = [
    ...blocked.map((r) => ({ item: r.item, kind: 'blocked' as const, age: r.age, holds: r.holdsUp })),
    ...deps.map((r) => ({ item: r.item, kind: 'dependency' as const, age: r.age, holds: r.affects })),
  ];
  const worst =
    all.sort((a, b) => b.holds - a.holds || (b.age ?? -1) - (a.age ?? -1) || a.item.id - b.item.id)[0] ?? null;
  return { hasBlocked, hasDeps, blocked: blocked.length, deps: deps.length, worst };
}
