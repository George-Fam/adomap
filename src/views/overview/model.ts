import type { WorkItem } from '../../api/generated/WorkItem';
import { cardRows, tally, type Tally } from '../../domain/workspace';
import { pointTotals, type PointTotals } from '../../domain/pace/points';
import type { ViewContext } from '../contract';
import { plural } from '../shared/format';
import {
  attentionInput,
  DEFAULT_STALE_DAYS,
  lateOff,
  ruleLate,
  ruleStale,
  undatedItems,
  type Hit,
} from '../attention/model';
import { heldCount, heldUp, worstHeld, type HeldUpContext } from '../blockers/model';

export interface Worst {
  item: WorkItem;
  detail: string;
}

export interface Signal {
  count: number;
  worst: Worst | null;
  off: string | null;
}

export interface OverviewSignals {
  heldUp: Signal & { blocked: number; dependencies: number; both: number };
  late: Signal & { undated: number };
  stale: Signal;
  done: Tally & PointTotals;
}

export type Inputs = HeldUpContext & Pick<ViewContext, 'ready' | 'units'>;

// Both rules list the worst first.
function listed(hits: readonly Hit[], byId: ReadonlyMap<number, WorkItem>): Signal {
  const [first] = hits;
  const item = first && byId.get(first.id);
  return { count: hits.length, worst: first && item ? { item, detail: first.detail } : null, off: null };
}
const off = (needs: string): Signal => ({ count: 0, worst: null, off: needs });

export function overviewSignals(ctx: Inputs): OverviewSignals {
  const { model, profile, byId } = ctx;
  const cards = cardRows(model).map((r) => r.item);
  const input = attentionInput(ctx, DEFAULT_STALE_DAYS);

  const lists = heldUp(ctx);
  const held = worstHeld(lists);
  const heldUpSignal = {
    ...heldCount(lists),
    blocked: lists.blocked.length,
    dependencies: lists.open.length,
    worst: held
      ? {
          item: held.item,
          detail:
            (held.age === null
              ? held.item.state
              : `${plural(held.age, 'day')} ${held.kind === 'blocked' ? `in ${held.item.state}` : 'open'}`) +
            (held.waiting > 0 ? `, holds up ${plural(held.waiting, 'item')}` : ''),
        }
      : null,
    off: null,
  };

  const lateNeeds = lateOff(input);
  const late = lateNeeds === null ? listed(ruleLate(input), byId) : off(`Needs the ${lateNeeds}.`);
  const undated = undatedItems(input).length;

  const stale = profile.fields.changed_date
    ? listed(ruleStale(input), byId)
    : off('Needs the changed date field in the profile.');

  const own = [...byId.values()].filter(ctx.isOwn);
  const done = { ...tally(cards.filter(ctx.isOwn)), ...pointTotals(ctx, own) };
  return { heldUp: heldUpSignal, late: { ...late, undated }, stale, done };
}
