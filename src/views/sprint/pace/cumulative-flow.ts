import { scaleLinear } from 'd3-scale';
import '../../../styles/burndown.css';
import { isAppError } from '../../../api/client';
import type { HistorySnapshot } from '../../../api/generated/HistorySnapshot';
import { burndownDays, burndownPlan, MONTHS } from '../../../domain/pace/burndown';
import {
  cumulativeFlowSeries,
  FLOW_CATEGORIES,
  flowTotal,
  type FlowCategory,
  type FlowPoint,
} from '../../../domain/pace/cumulativeFlow';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart, type ChartHandle } from '../../shared/chart/frame';
import { formatNumber, linearScale } from '../../shared/chart/layout';
import { drawLine, drawStackedArea, type Point as XY } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import { h } from '../../shared/dom';
import { daysControls, onWorkingOnlyChange, workingOnlyChoice } from './days';
import { paceInput, type PaceChart, type PaceContext } from './types';

/** What each category is called, and its colour (the state colours the rest of the app uses). */
const LAYERS: Record<FlowCategory, { label: string; color: string }> = {
  completed: { label: 'Completed', color: 'var(--s-completed)' },
  resolved: { label: 'Resolved', color: 'var(--s-resolved)' },
  in_progress: { label: 'In progress', color: 'var(--s-in_progress)' },
  proposed: { label: 'Not started', color: 'var(--s-proposed)' },
};
/** The shade of a non-working day; `.burndown-off` in burndown.css uses the same. */
const OFF = 'color-mix(in srgb, var(--muted) 22%, transparent)';

/**
 * Story points per state category and day over the sprint, stacked, "completed" at the bottom. The
 * history is the burndown's request (answered once for both), the day axis and the "Working days
 * only" choice are the burndown's too. Wide, like the burndown: it is a time axis of up to 60 days.
 */
export const cumulativeFlow: PaceChart = {
  id: 'cumulative-flow',
  title: 'Cumulative flow',
  wide: true,
  render(host, ctx) {
    const plan = burndownPlan(paceInput(ctx));
    if ('note' in plan) {
      const p = h('p', { class: 'sprint-muted pace-note' }, plan.note.replace('burndown', 'cumulative flow'));
      host.append(p);
      return { destroy: () => p.remove() };
    }
    host.classList.add('burndown');
    let dead = false;
    let stop: (() => void) | null = null;
    let chart: ChartHandle | null = null;
    let state: HTMLElement | null = h(
      'p',
      { class: 'burndown-state sprint-muted', role: 'status' },
      'Loading history…',
    );
    host.append(state);

    void ctx.history(plan.request).then((res) => {
      if (dead) return;
      state?.remove();
      state = null;
      if (isAppError(res)) {
        state = h(
          'p',
          { class: 'burndown-state sprint-muted', role: 'status' },
          `Could not load the history: ${res.message}`,
        );
        host.append(state);
        return;
      }
      const { calendar } = ctx.view;
      const mount = (focus: boolean): void => {
        const table = host.querySelector('.chart-toggle[aria-controls]')?.getAttribute('aria-pressed') === 'true';
        chart?.destroy();
        const { working, switchable, only } = burndownDays(
          calendar,
          plan.bounds,
          ctx.headless?.workingOnly ?? workingOnlyChoice(),
        );
        const controls = daysControls(calendar, switchable, only);
        chart = mountFlow(host, ctx, plan, res.snapshots, { working, only, controls });
        if (table) host.querySelector<HTMLButtonElement>('.chart-toggle[aria-controls]')?.click();
        if (focus) host.querySelector<HTMLButtonElement>('.burndown-days')?.focus();
      };
      mount(false);
      stop = onWorkingOnlyChange((source) => mount(source !== null && host.contains(source)));
    });

    return {
      destroy() {
        dead = true;
        stop?.();
        chart?.destroy();
        state?.remove();
      },
    };
  },
};

function mountFlow(
  host: HTMLElement,
  ctx: PaceContext,
  plan: { bounds: readonly Date[]; nowMs: number; nowInstant: string },
  snaps: readonly HistorySnapshot[],
  view: { working: readonly boolean[]; only: boolean; controls: readonly HTMLElement[] },
): ChartHandle {
  const fmt = formatNumber;
  const points = cumulativeFlowSeries(plan, snaps, ctx.visible, view);
  const last = points.length - 1;
  const offDays = view.working.filter((w) => !w).length;
  const shaded = !view.only && offDays > 0 && offDays < view.working.length;
  const reached = points.filter((p) => p.flow !== null);
  const running = reached.some((p) => p.sofar);
  // Bottom to top; a category nothing was ever in (no "resolved" state in the process) is left out.
  const layers = FLOW_CATEGORIES.filter((c) => reached.some((p) => (p.flow?.[c] ?? 0) > 0));
  const peak = Math.max(1, ...reached.map((p) => (p.flow ? flowTotal(p.flow) : 0)));
  const pts = (n: number): string => `${fmt(n)} pts`;
  const rowLabel = (p: FlowPoint): string => {
    const base = p.off ? `${p.label} (non-working)` : p.folded > 0 ? `${p.label} (+${p.folded} non-working)` : p.label;
    return p.sofar ? `${base} (so far)` : base;
  };

  const split = layers.map((c) => LAYERS[c].label.toLowerCase()).join(', ');
  const summary = view.only
    ? `Story points of the sprint by state category (${split}), stacked, at the start of the sprint's first working day and at the end of each of its ${last} working days.`
    : `Story points of the sprint by state category (${split}), stacked, at its start and at the end of each of its ${last} days${shaded ? '; non-working days are shaded' : ''}.`;
  return mountChart(host, {
    width: ctx.headless?.width,
    summary: `${summary}${running ? ` The last point is as of now, as ${view.only ? 'the next working day has not started' : 'today is not over'}.` : ''}`,
    height: 260,
    // Top of the stack first, as the layers read.
    legend: [
      ...[...layers].reverse().map((c) => ({ label: LAYERS[c].label, color: LAYERS[c].color })),
      ...(shaded ? [{ label: 'Non-working day', color: OFF }] : []),
      ...(running ? [{ label: 'So far (dashed edge)', color: 'var(--muted)', kind: 'dashed' as const }] : []),
    ],
    controls: view.controls,
    table: {
      caption: view.only
        ? 'Story points per state category and working day'
        : 'Story points per state category and day',
      columns: ['Day', ...[...layers].reverse().map((c) => LAYERS[c].label), 'Total'],
      rows: points.map((p) =>
        p.flow
          ? [rowLabel(p), ...[...layers].reverse().map((c) => fmt(p.flow?.[c] ?? 0)), fmt(flowTotal(p.flow))]
          : [rowLabel(p), ...layers.map(() => '–'), '–'],
      ),
    },
    draw({ g, width, height, tooltip }) {
      const y = linearScale(peak, height);
      const x = scaleLinear().domain([0, last]).range([0, width]);
      const step = width / last;
      if (shaded) {
        for (const p of points) {
          if (p.off) g.append(s('rect', { class: 'burndown-off', x: x(p.x - 1), y: 0, width: step, height }));
        }
      }
      axisLeft(g, y, width, { unit: 'pts' });
      const every = Math.max(1, Math.ceil(46 / Math.max(1, step)));
      axisBottom(g, x, height, {
        tickValues: points.filter((p) => p.x % every === 0 || p.x === last).map((p) => p.x),
        format: (v) => {
          const day = points[v]?.day;
          return day ? `${day.getDate()} ${MONTHS[day.getMonth()] ?? ''}` : 'Start';
        },
      });
      const xs = reached.map((p) => x(p.x));
      const series = layers.map((c) => ({
        color: LAYERS[c].color,
        values: reached.map((p) => p.flow?.[c] ?? 0),
      }));
      drawStackedArea(g, xs, series, y);
      // The top edge of each layer, so the layers read in both themes.
      let acc = reached.map(() => 0);
      for (const k of series) {
        acc = acc.map((v, i) => v + (k.values[i] ?? 0));
        const top = acc.map((v, i) => ({ x: xs[i] ?? 0, y: y(v) }));
        for (let i = 0; i + 1 < top.length; i++) {
          if ((k.values[i] ?? 0) > 0 || (k.values[i + 1] ?? 0) > 0) {
            // The segment to a "so far" point is dashed, as in the burndown.
            const dashed = reached[i + 1]?.sofar === true;
            drawLine(g, [top[i] as XY, top[i + 1] as XY], { color: k.color, width: 1.5, dashed });
          }
        }
      }
      // One focusable column per reached point, over the plot.
      for (const p of reached) {
        const f = p.flow;
        if (!f) continue;
        const x0 = Math.max(0, x(p.x) - step / 2);
        const x1 = Math.min(width, x(p.x) + step / 2);
        const r = s('rect', { class: 'burndown-hit', x: x0, y: 0, width: x1 - x0, height });
        r.style.cursor = 'default';
        g.append(r);
        tooltip.bind(
          r,
          {
            title: p.title,
            rows: [
              ...[...layers]
                .reverse()
                .map((c) => ({ label: LAYERS[c].label, value: pts(f[c]), color: LAYERS[c].color })),
              { label: 'Total', value: pts(flowTotal(f)) },
            ],
          },
          {
            label: `${p.title}: ${layers.map((c) => `${fmt(f[c])} ${LAYERS[c].label.toLowerCase()}`).join(', ')} points, ${fmt(flowTotal(f))} in all.`,
          },
        );
      }
    },
  });
}
