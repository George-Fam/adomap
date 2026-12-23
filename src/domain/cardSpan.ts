import type { WorkItem } from '../api/generated/WorkItem';
import { columnIndex, type MapColumn, type MapModel } from './mapModel';
import type { ColumnSpan, TeamAxis } from './teamAxis';
import { descendantsIn } from './workspace';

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

// Map only: leaves model untouched; burndown, velocity, forecasts, Rollup and Table read its cells as the card's own sprint.
// Run before withoutIdleColumns, or a column that receives such a card would be dropped.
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
