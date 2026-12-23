import type { WorkItem } from '../../api/generated/WorkItem';
import { cardRows, tally, type Tally } from '../../domain/workspace';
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
import { blockedRows, dependencyRows } from '../blockers/model';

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
  heldUp: Signal & { blocked: number; dependencies: number };
  late: Signal & { undated: number };
  stale: Signal;
  done: Tally;
}

type Inputs = Pick<ViewContext, 'model' | 'profile' | 'byId' | 'links' | 'ready' | 'asOf' | 'sprints'>;

// Both rules list the worst first.
function listed(hits: readonly Hit[], byId: ReadonlyMap<number, WorkItem>): Signal {
  const [first] = hits;
  const item = first && byId.get(first.id);
  return { count: hits.length, worst: first && item ? { item, detail: first.detail } : null, off: null };
}
const off = (needs: string): Signal => ({ count: 0, worst: null, off: needs });

export function overviewSignals(ctx: Inputs): OverviewSignals {
  const { model, profile, byId, asOf } = ctx;
  const rows = cardRows(model);
  const input = attentionInput(ctx, DEFAULT_STALE_DAYS);

  const cardIds = new Set(rows.map((r) => r.item.id));
  const blockers = { byId, profile, links: ctx.links, sprints: ctx.sprints, asOf, cardIds };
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

  const lateNeeds = lateOff(input);
  const late = lateNeeds === null ? listed(ruleLate(input), byId) : off(`Needs the ${lateNeeds}.`);
  const undated = undatedItems(input).length;

  const stale = profile.fields.changed_date
    ? listed(ruleStale(input), byId)
    : off('Needs the changed date field in the profile.');

  return { heldUp, late: { ...late, undated }, stale, done: tally(rows.map((r) => r.item)) };
}
