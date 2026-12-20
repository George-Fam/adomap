import { isAppError } from '../../api/client';
import type { WorkItem } from '../../api/generated/WorkItem';
import { forecastItem, forecastPlan, forecastPrecheck, type Forecast } from '../../domain/pace/forecast';
import { forecastInput, isForecastable, itemScope } from '../../domain/pace/itemForecast';
import { shareHistory } from '../../domain/pace/share';
import { childrenIndex } from '../../domain/workspace';
import type { ViewActions, ViewContext } from '../contract';
import type { PaceContext } from '../sprint/pace/types';

type Load = ViewActions['loadHistory'];

/**
 * History answers shared by everything that forecasts in one workspace context (the detail panel and
 * the Rollup): the request is the same for every item, so the first forecast loads and the others
 * reuse it. A new context (a data update) starts again.
 */
const loaders = new WeakMap<ViewContext, Load>();
const childIndexes = new WeakMap<ViewContext, ReturnType<typeof childrenIndex>>();

export function historyOf(ctx: ViewContext, actions: Pick<ViewActions, 'loadHistory'>): Load {
  let load = loaders.get(ctx);
  if (!load) {
    load = shareHistory(actions.loadHistory);
    loaders.set(ctx, load);
  }
  return load;
}

/** Whether the forecast applies to `item`: not a card, with card-level descendants below it. */
export function canForecast(ctx: ViewContext, item: WorkItem): boolean {
  let kids = childIndexes.get(ctx);
  if (!kids) {
    kids = childrenIndex(ctx.byId.values());
    childIndexes.set(ctx, kids);
  }
  return isForecastable(item, ctx, kids);
}

/** The context a pace chart draws with, outside the Sprint view. */
export function paceContextOf(
  ctx: ViewContext,
  actions: Pick<ViewActions, 'loadHistory' | 'select' | 'openItem'>,
): PaceContext {
  const input = forecastInput(ctx);
  return {
    view: ctx,
    sprint: input.sprint,
    usePoints: input.usePoints,
    visible: input.visible,
    selectSprint: () => undefined,
    actions,
    history: historyOf(ctx, actions),
  };
}

/** The forecast of `item`, or the note saying why there is none (including a failed history load). */
export async function itemForecast(
  ctx: ViewContext,
  actions: Pick<ViewActions, 'loadHistory'>,
  item: WorkItem,
): Promise<Forecast | { note: string }> {
  const input = forecastInput(ctx);
  const plan = forecastPlan(input);
  const why = forecastPrecheck(input, plan);
  if (why) return { note: why };
  const result = await historyOf(ctx, actions)({ instants: plan.boundaries.map((b) => b.instant), iteration: null });
  if (isAppError(result)) return { note: `Could not load the backlog history: ${result.message}` };
  return forecastItem(input, plan, result, itemScope(item));
}
