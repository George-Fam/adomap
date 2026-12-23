import type { WorkItem } from '../api/generated/WorkItem';
import { columnIndex, withoutIdleColumns, type MapColumn, type MapModel } from './mapModel';
import type { ForecastTeams } from './pace/teamPace';
import { defaultTeamAxis, type ColumnSpan, type TeamAxis } from './teamAxis';
import { childrenIndex, descendantsIn } from './workspace';

export type Placer = ReturnType<TeamAxis['placeOn']>;

export function columnPlacer(columns: readonly MapColumn[]): Placer {
  const columnOf = columnIndex(columns);
  return (path) => {
    const i = columnOf.get(path);
    return i === undefined ? undefined : { first: i, last: i };
  };
}

export function cardSpan(card: WorkItem, below: readonly WorkItem[], place: Placer): ColumnSpan | null {
  let first = Infinity;
  let last = -Infinity;
  for (const it of below) {
    const at = it.state_category === 'removed' ? undefined : place(it.iteration);
    if (at === undefined) continue;
    first = Math.min(first, at.first);
    last = Math.max(last, at.last);
  }
  return first === Infinity ? (place(card.iteration) ?? null) : { first, last };
}

export interface ItemsSpan {
  first: MapColumn;
  last: MapColumn;
}

// Uses the same axis and span as the Map "From items" mark and Roadmap bar so every view agrees on an unplanned item's span.
export function itemsSpanFinder(
  model: MapModel,
  teams: ForecastTeams | undefined,
  items: Iterable<WorkItem>,
): (item: WorkItem) => ItemsSpan | null {
  const axis = defaultTeamAxis(model, teams);
  const full = axis?.model ?? model;
  const place = axis?.placeOn(full.columns) ?? columnPlacer(full.columns);
  const kids = childrenIndex(items);
  return (item) => {
    if (place(item.iteration)) return null;
    const span = cardSpan(item, descendantsIn(item.id, kids), place);
    const first = span ? full.columns[span.first] : undefined;
    const last = span ? full.columns[span.last] : undefined;
    return first && last ? { first, last } : null;
  };
}

// Map only: leaves model untouched; burndown, velocity, forecasts, Rollup and Table read its cells as the card's own sprint.
export function placeByItems(
  model: MapModel,
  kids: ReadonlyMap<number, WorkItem[]>,
  place: Placer = columnPlacer(model.columns),
): { model: MapModel; fromItems: Map<number, ItemsSpan> } {
  const unplanned = model.columns.length - 1;
  const fromItems = new Map<number, ItemsSpan>();
  const groups = model.groups.map((g) => {
    const cells = g.cells.map((cell, i) => (i === unplanned ? [] : [...cell]));
    for (const card of g.cells[unplanned] ?? []) {
      const span = cardSpan(card, descendantsIn(card.id, kids), place);
      const first = span ? model.columns[span.first] : undefined;
      const last = span ? model.columns[span.last] : undefined;
      if (span && first && last) fromItems.set(card.id, { first, last });
      cells[span?.first ?? unplanned]?.push(card);
    }
    return { ...g, cells };
  });
  return { model: { ...model, groups }, fromItems };
}

// withoutIdleColumns checks only each card's own sprint, so it would drop an undated column (like Later) used only by items below a card.
// Keep each item's own columns rather than the card's full span, so an unused undated column between two used sprints stays dropped.
export function withSpanColumns(
  model: MapModel,
  kids: ReadonlyMap<number, WorkItem[]>,
  place: Placer = columnPlacer(model.columns),
): MapModel {
  const kept = new Set(withoutIdleColumns(model).columns);
  if (kept.size === model.columns.length) return model;
  for (const card of model.groups.flatMap((g) => g.cells.flat())) {
    for (const it of descendantsIn(card.id, kids)) {
      const at = it.state_category === 'removed' ? undefined : place(it.iteration);
      if (at) for (const c of model.columns.slice(at.first, at.last + 1)) kept.add(c);
    }
  }
  const stays = (_: unknown, i: number): boolean => kept.has(model.columns[i] as MapColumn);
  return {
    ...model,
    columns: model.columns.filter(stays),
    groups: model.groups.map((g) => ({ ...g, cells: g.cells.filter(stays) })),
  };
}
