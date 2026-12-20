/**
 * The Overview's signals (#136), each computed by the view its card opens: Blockers' blocked and
 * dependency rows, Attention's rules, the toolbar's tally. No DOM.
 */
import type { WorkItem } from '../../api/generated/WorkItem';
import { columnIndex } from '../../domain/mapModel';
import { columnEnd, hasDates, localDayEnd } from '../../domain/sprints';
import { cardRows, tally, type Tally } from '../../domain/workspace';
import type { ViewContext } from '../contract';
import { plural } from '../shared/format';
import {
  DEFAULT_STALE_DAYS,
  ruleCarryOver,
  ruleLateTarget,
  ruleStale,
  type AttentionInput,
  type Hit,
} from '../attention/model';
import { blockedRows, dependencyRows } from '../blockers/model';

/** The item a card names as the worst, and why. */
export interface Worst {
  item: WorkItem;
  detail: string;
}

/** A count with its worst item, or why it cannot be counted (`off`: the profile lacks a field). */
export interface Signal {
  count: number;
  worst: Worst | null;
  off: string | null;
}

export interface OverviewSignals {
  /** Open items in a blocked state plus open external dependencies; worst: the longest blocked. */
  heldUp: Signal & { blocked: number; dependencies: number };
  /** Open items past their target date; worst: the most days late. */
  late: Signal;
  /** In progress without a change for `DEFAULT_STALE_DAYS` (Attention's threshold when it opens); worst: the longest unchanged. */
  stale: Signal;
  /** Open items in finished sprints; worst: the one in the oldest sprint. */
  carriedOver: Signal;
  /** The cards at the card level. */
  done: Tally;
}

type Inputs = Pick<ViewContext, 'model' | 'profile' | 'byId' | 'links' | 'ready' | 'asOf'>;

/** The hit whose item has the smallest `key` (ties: the lowest id), as a worst item; null without hits. */
function worstOf(
  hits: readonly Hit[],
  byId: ReadonlyMap<number, WorkItem>,
  key: (it: WorkItem) => number,
): Worst | null {
  let best: { item: WorkItem; detail: string; k: number } | null = null;
  for (const hit of hits) {
    const item = byId.get(hit.id);
    if (!item) continue;
    const k = key(item);
    if (best === null || k < best.k || (k === best.k && item.id < best.item.id)) best = { item, detail: hit.detail, k };
  }
  return best && { item: best.item, detail: best.detail };
}

const signal = (hits: readonly Hit[], worst: Worst | null): Signal => ({ count: hits.length, worst, off: null });
const off = (field: string): Signal => ({ count: 0, worst: null, off: `Needs the ${field} field in the profile.` });

export function overviewSignals(ctx: Inputs): OverviewSignals {
  const { model, profile, byId, asOf } = ctx;
  const rows = cardRows(model);
  const items = [...byId.values()];
  const input: AttentionInput = {
    items,
    cards: rows.map((r) => ({ item: r.item, column: r.column, grouped: r.group !== null })),
    columns: model.columns,
    profile,
    asOf,
    ready: ctx.ready,
    staleDays: DEFAULT_STALE_DAYS,
  };
  const f = profile.fields;
  const dated = model.columns.some(hasDates);

  const cardIds = new Set(rows.map((r) => r.item.id));
  const blockers = { byId, profile, links: ctx.links, asOf, cardIds };
  const blocked = blockedRows(blockers);
  const deps = dependencyRows(blockers).open;
  // Both lists come oldest first.
  const held = blocked[0] ?? deps[0];
  const heldUp = {
    count: blocked.length + deps.length,
    blocked: blocked.length,
    dependencies: deps.length,
    worst: held
      ? {
          item: held.item,
          detail:
            held.age === null
              ? held.item.state
              : `${plural(held.age, 'day')} ${blocked[0] ? `in ${held.item.state}` : 'open'}`,
        }
      : null,
    off: null,
  };

  const lateHits = f.target_date ? ruleLateTarget(input) : null;
  const late = lateHits
    ? signal(
        lateHits,
        worstOf(lateHits, byId, (it) => localDayEnd(it.target) ?? Number.POSITIVE_INFINITY),
      )
    : off('target date');

  const staleHits = f.changed_date ? ruleStale(input) : null;
  // The rule lists the longest unchanged first.
  const stale = staleHits
    ? signal(
        staleHits,
        worstOf(staleHits.slice(0, 1), byId, () => 0),
      )
    : off('changed date');

  const index = columnIndex(model.columns);
  const sprintEnd = (it: WorkItem): number => {
    const col = model.columns[index.get(it.iteration) ?? -1];
    return (col && columnEnd(col)) ?? Number.POSITIVE_INFINITY;
  };
  const carryHits = dated ? ruleCarryOver(input) : null;
  const carriedOver = carryHits
    ? signal(carryHits, worstOf(carryHits, byId, sprintEnd))
    : { count: 0, worst: null, off: 'Needs sprints with dates.' };

  return { heldUp, late, stale, carriedOver, done: tally(rows.map((r) => r.item)) };
}
