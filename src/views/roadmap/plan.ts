import type { WorkItem } from '../../api/generated/WorkItem';
import { byDate, columnPlacer, withSpanColumns } from '../../domain/cardSpan';
import type { MapColumn, MapModel } from '../../domain/mapModel';
import { findConflicts, type Conflict } from '../../domain/roadmapConflicts';
import { defaultTeamAxis, type TeamAxis } from '../../domain/teamAxis';
import { groupWorkFinder, type GroupWorkOf } from '../../domain/pace/progress';
import { byBacklog, childrenIndex, isDone, openEdges } from '../../domain/workspace';
import type { ViewContext } from '../contract';
import { targetText, type TargetText } from '../shared/dueText';
import {
  boardTime,
  columnTimings,
  computeCard,
  conflictDays,
  isUndated,
  plannedIn,
  targetPlacer,
  type ColumnTiming,
  type RoadmapCard,
  type TargetPlace,
} from './model';

export interface Row {
  card: WorkItem;
  data: RoadmapCard;
  target: TargetText | null;
  mark: TargetPlace | null;
}

export interface Plan {
  model: MapModel;
  axis: TeamAxis | null;
  cols: readonly MapColumn[];
  timings: ColumnTiming[];
  undated: boolean;
  cardCount: number;
  conflicts: Conflict[];
  daysOf: (c: Conflict) => number | null;
  grouped: boolean;
  // In the order of `groups`.
  workOf: GroupWorkOf;
  groups: Array<{ key: string; item: WorkItem | null; rows: Row[] }>;
}

export function plan(ctx: ViewContext): Plan {
  const { asOf } = ctx;
  const axis = defaultTeamAxis(ctx.model, ctx.forecastTeams);
  const kids = childrenIndex(ctx.byId.values());
  const full = byDate(axis?.model ?? ctx.model);
  const model = withSpanColumns(full, kids, axis?.placeOn(full.columns));
  const placeOf = axis?.placeOn(model.columns) ?? columnPlacer(model.columns);
  const cols = model.columns;
  const n = cols.length;
  const cardCount = model.groups.reduce((k, g) => k + g.cells.reduce((m, c) => m + c.length, 0), 0);
  const dataById = new Map<number, RoadmapCard>();
  for (const g of model.groups)
    for (const c of g.cells.flat()) dataById.set(c.id, computeCard(c, kids, cols, ctx, placeOf));
  const timeOf = boardTime(axis, cols);
  const planned = new Map(
    model.groups.flatMap((g) => g.cells.flat()).map((c) => [c.id, plannedIn(c, kids, timeOf)] as const),
  );
  const conflicts = findConflicts(openEdges(model), planned);
  const daysOf = (c: Conflict): number | null => conflictDays(c, planned, axis ? null : cols);
  const undated = isUndated(cols);
  const placeTarget = targetPlacer(cols);
  const rowOf = (card: WorkItem): Row => {
    const target = targetText(card, ctx.sprints, asOf);
    const date = target?.day.date;
    const at = target?.day.sprint == null ? 'dayStart' : 'dayEnd';
    // The end of the sprint says nothing more about a done card, and on a big board most cards are done.
    const drawn = date && !undated && (at === 'dayStart' || !isDone(card));
    const mark = drawn ? placeTarget(date, at) : null;
    return { card, data: dataById.get(card.id) as RoadmapCard, target, mark };
  };
  const groups = model.groups.map((g, gi) => {
    const rows = g.cells.flat().map(rowOf);
    rows.sort((a, b) => (a.data.span?.first ?? n) - (b.data.span?.first ?? n) || byBacklog(a.card, b.card));
    return {
      key: String(g.item?.id ?? `u${gi}`),
      item: g.item,
      rows,
    };
  });
  const grouped = model.groupLevel !== model.cardLevel;
  const timings = columnTimings(cols, asOf);
  const workOf = groupWorkFinder({ ...ctx, model }, ctx.byId.values());
  return { model, axis: axis ?? null, cols, timings, undated, cardCount, conflicts, daysOf, grouped, workOf, groups };
}
