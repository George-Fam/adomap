import { byDate } from '../../domain/cardSpan';
import { plannedConflict, type ConflictKind, type Planned } from '../../domain/roadmapConflicts';
import { defaultTeamAxis } from '../../domain/teamAxis';
import { childrenIndex, openEdges } from '../../domain/workspace';
import type { ViewContext } from '../contract';
import { laneSprints } from './lanes';
import { boardTime, plannedIn } from './model';

export type ConflictFinder = (pred: number, succ: number) => ConflictKind | null;

// Answers for one pair of cards what the Roadmap shows, for the side panel.
// It uses the board's time source: team lanes compare real sprint dates, the plain Roadmap compares
// columns (dates in whole-project scope). Overlapping dates can conflict in lanes and not without them.
export function conflictFinder(ctx: Pick<ViewContext, 'model' | 'byId' | 'forecastTeams' | 'lanes'>): ConflictFinder {
  const { model, byId, lanes } = ctx;
  const timeOf = lanes
    ? laneSprints(lanes.snapshot).timeOf
    : boardTime(defaultTeamAxis(model, ctx.forecastTeams), byDate(model).columns);
  const kids = childrenIndex(byId.values());
  const open = new Set(openEdges(model).map(([p, s]) => `${p}>${s}`));
  // Cards are worked out only when asked for: the panel needs a handful, not the whole board.
  const planned = new Map<number, Planned | null>();
  const plannedOf = (id: number): Planned | null => {
    const known = planned.get(id);
    if (known !== undefined) return known;
    const card = byId.get(id);
    const p = card ? plannedIn(card, kids, timeOf) : null;
    planned.set(id, p);
    return p;
  };
  return (pred, succ) => {
    if (!open.has(`${pred}>${succ}`)) return null;
    const [p, s] = [plannedOf(pred), plannedOf(succ)];
    return p && s ? plannedConflict(p, s) : null;
  };
}
