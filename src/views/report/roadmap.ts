import type { StateCategory } from '../../api/generated/StateCategory';
import { isDone } from '../../domain/workspace';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { ViewContext } from '../contract';
import { groupShare } from '../../domain/pace/progress';
import { groupProgress } from '../roadmap/group';
import { plan, type Row } from '../roadmap/plan';
import { shortDates } from './text';

export interface RoadmapGroup {
  kind: 'group';
  title: string;
  meta: string;
}

export interface RoadmapBar {
  kind: 'card';
  title: string;
  category: StateCategory;
  span: { first: number; last: number } | null;
  pct: number;
  blocked: number;
  // Open items without an iteration, shown in the last column as on the board.
  unplanned: number;
  target: { column: number; frac: number; after: boolean; sprintEnd: boolean; late: boolean } | null;
}

export type RoadmapRow = RoadmapGroup | RoadmapBar;

export interface RoadmapColumn {
  name: string;
  dates: string;
  current: boolean;
}

export interface RoadmapData {
  columns: RoadmapColumn[];
  rows: RoadmapRow[];
}

function barOf({ card, data, target, mark }: Row): RoadmapBar {
  return {
    kind: 'card',
    title: card.title,
    category: card.state_category,
    span: data.span,
    pct: data.pct,
    blocked: data.blocked,
    unplanned: data.openUnplanned,
    target: mark && target ? { ...mark, sprintEnd: target.day.sprint !== null, late: target.late !== null } : null,
  };
}

// The board of the Roadmap view with every group open and "Show done" off. Null when no open card is in a sprint.
export function roadmapData(ctx: ViewContext, matches: (it: WorkItem) => boolean): RoadmapData | null {
  const p = plan(ctx);
  const work = p.workOf((id) => {
    const it = ctx.byId.get(id);
    return it !== undefined && matches(it);
  });
  const cardsOf = (list: readonly Row[]): WorkItem[] => list.map((r) => r.card);
  const rows = p.groups.flatMap((g, i): RoadmapRow[] => {
    const matching = g.rows.filter((r) => matches(r.card));
    const shown = matching.filter((r) => !isDone(r.card));
    if (shown.length === 0) return [];
    const meta = groupProgress(cardsOf(matching), cardsOf(shown), groupShare(work[i])).text;
    return [
      ...(p.grouped ? [{ kind: 'group' as const, title: g.item?.title ?? 'Ungrouped', meta }] : []),
      ...shown.map(barOf),
    ];
  });
  if (!rows.some((r) => r.kind === 'card' && r.span)) return null;
  return {
    columns: p.cols.map((c, i) => ({
      name: c.name,
      dates: shortDates(c.start, c.finish, ctx.asOf),
      current: p.timings[i] === 'current',
    })),
    rows,
  };
}
