import type { AppError } from '../../../api/generated/AppError';
import type { HistoryRequest } from '../../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../../api/generated/HistoryResult';
import { isAppError } from '../../../api/client';
import { chartRegion } from '../../shared/chart';
import { h } from '../../shared/dom';
import { pointsBanner } from './points-note';
import type { PaceChart, PaceChartView, PaceContext } from './types';
import { burndown } from './burndown';
import { criticalPath } from './critical-path';
import { cumulativeFlow } from './cumulative-flow';
import { forecast } from './forecast';
import { velocity } from './velocity';

/**
 * The charts of the Pace panel, in display order. To add one: a file `pace/<name>.ts` exporting a
 * `PaceChart`, and one line here.
 */
export const CHARTS: readonly PaceChart[] = [burndown, cumulativeFlow, velocity, forecast, criticalPath];

/** Whether the panel is open; kept across sprints and data updates, set per project by `setPaceOpen`. */
let paceOpen = false;

/** Opens or closes the panel from the next render on (a project's remembered state). */
export function setPaceOpen(open: boolean): void {
  paceOpen = open;
}

/**
 * `load` with answers shared per request (same instants and iteration, same order) until the
 * returned function is dropped. A failure is not kept: the next ask tries again.
 */
export function sharedHistory(
  load: (request: HistoryRequest) => Promise<HistoryResult | AppError>,
): (request: HistoryRequest) => Promise<HistoryResult | AppError> {
  const answers = new Map<string, Promise<HistoryResult | AppError>>();
  return (request) => {
    const key = JSON.stringify([request.iteration, request.instants]);
    let answer = answers.get(key);
    if (!answer) {
      answer = load(request).then((r) => {
        if (isAppError(r)) answers.delete(key);
        return r;
      });
      answers.set(key, answer);
    }
    return answer;
  };
}

/**
 * The collapsible "Pace" panel of the Sprint view: one titled region per chart of `CHARTS`. The
 * charts are drawn only while the panel is open (they may load history), and destroyed when it
 * closes or the view re-renders.
 */
export function renderPace(container: HTMLElement, ctx: PaceContext, charts = CHARTS): PaceChartView {
  const body = h('div', { class: 'pace-body' });
  const panel = h('details', { class: 'pace' }, h('summary', { class: 'pace-summary' }, 'Pace'), body);
  panel.open = paceOpen;
  container.append(panel);
  let views: PaceChartView[] = [];

  function mount(): void {
    if (charts.length === 0) {
      body.append(h('p', { class: 'pace-empty sprint-muted' }, 'No pace charts yet.'));
      return;
    }
    // With the points on another level: the note once, and only the charts that do not count points.
    const banner = pointsBanner(ctx);
    if (banner) body.append(banner);
    for (const chart of charts) {
      if (banner && chart.points) continue;
      const { region, host } = chartRegion(`pace-${chart.id}`, chart.title);
      if (chart.wide) region.classList.add('pace-wide');
      body.append(region);
      views.push(chart.render(host, ctx));
    }
  }

  function unmount(): void {
    for (const v of views) v.destroy();
    views = [];
    body.replaceChildren();
  }

  panel.addEventListener('toggle', () => {
    paceOpen = panel.open;
    ctx.onOpenChange?.(panel.open);
    if (panel.open && views.length === 0 && body.childElementCount === 0) mount();
    else if (!panel.open) unmount();
  });
  if (panel.open) mount();
  return { destroy: unmount };
}
