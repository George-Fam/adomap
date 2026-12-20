/**
 * What the widgets show, from a snapshot and the shared profile: the levels and the current sprint
 * as the Sprint view picks them, the sprint's summary, and the Held up count. No DOM. Type, state
 * and level names all come from the profile.
 */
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
  /** Story points when the profile names a points field, else item counts (as the Sprint view). */
  usePoints: boolean;
  /** The level counted instead of the default cards, which carry no points (`pointedBelow`); else null. */
  pointedLevel: number | null;
}

/**
 * The context with the levels the workspace starts with when nothing is chosen; when the cards
 * there carry no story points but a level below them does, that level, as the Sprint view's summary
 * and pace charts count it (`pointedBelow`), so the points widgets count something.
 */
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

/** The cards in column `col` of the model. */
export function cardsIn(ctx: ViewContext, col: number): WorkItem[] {
  return ctx.model.groups.flatMap((g) => g.cells[col] ?? []);
}

/** The sprint the Sprint view opens on: the running one, else the last started (`defaultSprint`). */
export function currentSprint(ctx: ViewContext): number | null {
  const open = ctx.model.columns.map((_, i) => cardsIn(ctx, i).some((it) => !isDone(it)));
  return defaultSprint(ctx.model.columns, ctx.asOf, open);
}

/** The current sprint's summary by status, or null when there is no sprint. */
export function sprintSummary(view: WidgetView): { sprint: number; summary: Summary } | null {
  const sprint = currentSprint(view.ctx);
  if (sprint === null) return null;
  const col = view.ctx.model.columns[sprint];
  return { sprint, summary: summarize(cardsIn(view.ctx, sprint), col?.finish ?? null, view.ctx.profile) };
}

export interface Worst {
  item: WorkItem;
  kind: 'blocked' | 'dependency';
  /** Days in its state; null when no date is known. */
  age: number | null;
  /** Open work it holds up: open cards downstream and open descendants (blocked), or the parent's open work (dependency). */
  holds: number;
}

export interface HeldUp {
  /** Whether the profile names blocked states / dependency types: without them, that count means nothing. */
  hasBlocked: boolean;
  hasDeps: boolean;
  blocked: number;
  /** Open external dependencies. */
  deps: number;
  /** The open item that holds up the most work; then the oldest, then the lowest id. */
  worst: Worst | null;
}

/** The Blockers view's numbers: open blocked items and open external dependencies, and the worst of them. */
export function heldUp(ctx: ViewContext): HeldUp {
  const cardIds = new Set(cardRows(ctx.model).map((r) => r.item.id));
  const inp = { byId: ctx.byId, profile: ctx.profile, links: ctx.links, asOf: ctx.asOf, cardIds };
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
