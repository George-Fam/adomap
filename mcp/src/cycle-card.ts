// The image of `get_cycle_time`: a summary card, drawn by `render.ts` like the Pace panel's charts.
// The app shows no cycle time view; this "chart" exists for the MCP server's image only. It renders
// what `render.ts` reads: a `.pace-card` of paragraphs and list entries, the large numbers as
// `.pace-big`, item names as `.pace-ttf-item`, their days as `.pace-ttf-days`.
import {
  CYCLE_WINDOW,
  OUTLIERS_LEAD,
  cycleUnit,
  headlineParts,
  missingFields,
  timeToFinish,
  tooFewText,
  trendText,
  type FinishedItem,
} from '../../src/domain/pace/cycleTime';
import { plural } from '../../src/domain/pace/stats';
import { h } from '../../src/views/shared/dom';
import { paceInput, type PaceChart } from '../../src/views/sprint/pace/types';

/** " 2 finished items without usable dates left out.", or '' for none. */
function skipped(n: number): string {
  return n === 0 ? '' : ` ${plural(n, 'finished item')} without usable dates left out.`;
}

export const cycleCard: PaceChart = {
  id: 'cycle-time',
  title: 'Time to finish',
  render(host, ctx) {
    const card = h('div', { class: 'pace-card' });
    host.append(card);
    const done = { destroy: () => card.remove() };
    const missing = missingFields(ctx.view.profile, true);
    if (missing.length > 0) {
      card.append(h('p', {}, `Cycle time needs ${missing.join(' and ')}; this profile has none.`));
      return done;
    }
    const t = timeToFinish(paceInput(ctx));
    const unit = cycleUnit(ctx.view.calendar);
    if (t.finished.length === 0) {
      card.append(
        h(
          'p',
          {},
          `No finished items with an activated and a closed date in the last ${CYCLE_WINDOW} sprints.` +
            skipped(t.skippedFinished),
        ),
      );
      return done;
    }
    const list = (items: readonly FinishedItem[]): HTMLElement =>
      h(
        'ul',
        {},
        ...items.map((f) =>
          h(
            'li',
            {},
            h('span', { class: 'pace-ttf-item' }, `#${f.item.id} ${f.item.title}`),
            h('span', { class: 'pace-ttf-days' }, ` (${plural(f.days, unit)})`),
          ),
        ),
      );
    const head = headlineParts(t, unit);
    if (head) {
      card.append(
        h('p', {}, ...head.map((part) => (part.big ? h('strong', { class: 'pace-big' }, part.text) : part.text))),
      );
    } else {
      card.append(h('p', {}, tooFewText(t.finished.length)), list(t.finished));
    }
    if (t.trend) card.append(h('p', {}, trendText(t.trend, t.sprints)));
    if (t.outliers.length > 0) card.append(h('p', {}, OUTLIERS_LEAD), list(t.outliers));
    const range = t.from === t.to ? t.from : `${t.from} to ${t.to}`;
    card.append(
      h(
        'p',
        { class: 'sprint-muted' },
        `${plural(t.finished.length, 'finished item')}, ${range}, from activated to closed, in ${unit}s.${skipped(t.skippedFinished)}`,
      ),
    );
    return done;
  },
};
