import type { Iteration } from '../../api/generated/Iteration';
import type { WorkItem } from '../../api/generated/WorkItem';
import { itemsSpanFinder, type ItemsSpan } from '../../domain/cardSpan';
import type { MapColumn } from '../../domain/mapModel';
import { DAY, columnEnd, columnStart } from '../../domain/sprints';
import { snapshotTeams } from '../../domain/teams';
import { childrenIndex, descendantsIn } from '../../domain/workspace';
import type { ViewContext } from '../contract';

interface Placed {
  column: MapColumn;
  start: number;
  end: number;
}

// Without lanes: the Map's span. With lanes the items can sit in several teams' sprints, so the row names the
// sprints the earliest and the latest planned items are really in (undated ones after the dated), as the Roadmap bar spans them.
export function itemsPlannedFinder(ctx: ViewContext): (item: WorkItem) => ItemsSpan | null {
  const items = [...ctx.byId.values()];
  if (!ctx.lanes) return itemsSpanFinder(ctx.model, ctx.forecastTeams, items);
  const { snapshot } = ctx.lanes;
  const all: Iteration[] = [...snapshot.iterations, ...snapshotTeams(snapshot).flatMap((t) => t.iterations)];
  const firstOf = new Map<string, Iteration>();
  for (const it of all) if (!firstOf.has(it.path)) firstOf.set(it.path, it);
  const datedEnd = Math.max(
    0,
    ...[...firstOf.values()].map((it) => (columnStart(it) !== null ? (columnEnd(it) ?? 0) : 0)),
  );
  const copies = new Map<string, number>();
  for (const it of firstOf.values()) copies.set(it.name, (copies.get(it.name) ?? 0) + 1);
  // Two teams can each own a sprint of the same name: show the path then, so the reader can tell them apart.
  const labelOf = (it: Iteration): string =>
    (copies.get(it.name) ?? 0) > 1 ? it.path.split('\\').slice(1).join('\\') || it.path : it.name;
  const placed = new Map<string, Placed>();
  let later = 0;
  for (const it of firstOf.values()) {
    const start = columnStart(it);
    const end = columnEnd(it);
    const dated = start !== null && end !== null && end > start;
    const at = dated ? { start, end } : { start: datedEnd + later * 21 * DAY, end: datedEnd + ++later * 21 * DAY };
    placed.set(it.path, { column: { path: it.path, name: labelOf(it), start: it.start, finish: it.finish }, ...at });
  }
  const kids = childrenIndex(items);

  return (item) => {
    if (placed.has(item.iteration)) return null;
    let first: Placed | undefined;
    let last: Placed | undefined;
    for (const w of descendantsIn(item.id, kids)) {
      const p = w.state_category === 'removed' ? undefined : placed.get(w.iteration);
      if (!p) continue;
      if (!first || p.start < first.start) first = p;
      if (!last || p.end > last.end || (p.end === last.end && p.start > last.start)) last = p;
    }
    return first && last ? { first: first.column, last: last.column } : null;
  };
}
