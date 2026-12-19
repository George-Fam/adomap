import { scaleLinear } from 'd3-scale';
import '../../../styles/burndown.css';
import { isAppError } from '../../../api/client';
import type { HistorySnapshot } from '../../../api/generated/HistorySnapshot';
import {
  burndownDays,
  burndownPlan,
  burndownSeries,
  burndownTotal as total,
  MONTHS,
  type BurndownMini as Mini,
  type BurndownPoint as Point,
} from '../../../domain/pace/burndown';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart, type ChartHandle } from '../../shared/chart/frame';
import { formatNumber, linearScale } from '../../shared/chart/layout';
import { drawLine, drawStackedArea, type Point as XY } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { h } from '../../shared/dom';
import { paceInput, type PaceChart, type PaceChartView, type PaceContext } from './types';

const READY = 'var(--s-proposed)';
const PROGRESS = 'var(--s-in_progress)';
const BLOCKED = 'var(--crit)';
const IDEAL = 'var(--fg)';
/** The shade of a non-working day; `.burndown-off` in burndown.css uses the same. */
const OFF = 'color-mix(in srgb, var(--muted) 22%, transparent)';

/** "Working days only" is on; kept for the session, like the Pace panel's open state. */
let workingOnly = false;

function note(host: HTMLElement, text: string): PaceChartView {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

export const burndown: PaceChart = {
  id: 'sprint-burndown',
  title: 'Sprint burndown',
  wide: true,
  render(host, ctx) {
    const plan = burndownPlan(paceInput(ctx));
    if ('note' in plan) return note(host, plan.note);
    host.classList.add('burndown');
    let dead = false;
    let chart: ChartHandle | null = null;
    let detail: HTMLElement | null = null;
    let state: HTMLElement | null = h(
      'p',
      { class: 'burndown-state sprint-muted', role: 'status' },
      'Loading history…',
    );
    host.append(state);
    const setDetail = (el: HTMLElement | null): void => {
      detail?.remove();
      detail = el;
      if (el) host.append(el);
    };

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
        setDetail(null);
        // The switch only when it changes something: some days are working days, some are not.
        const { working, switchable, only } = burndownDays(
          calendar,
          plan.bounds,
          ctx.headless?.workingOnly ?? workingOnly,
        );
        const controls: HTMLElement[] = [];
        if (!calendar) {
          controls.push(
            h('span', { class: 'sprint-muted burndown-calendar' }, 'No team working days: every day counts'),
          );
        } else if (switchable) {
          const toggle = h(
            'button',
            {
              type: 'button',
              class: 'chart-toggle burndown-days',
              'aria-pressed': String(only),
              title: only ? 'Show every day of the sprint' : 'Take the non-working days out of the axis',
            },
            'Working days only',
          );
          toggle.addEventListener('click', () => {
            workingOnly = !workingOnly;
            mount(true);
          });
          controls.push(toggle);
        }
        chart = mountBurndown(host, ctx, plan, res.snapshots, setDetail, { working, only, controls });
        if (table) host.querySelector<HTMLButtonElement>('.chart-toggle[aria-controls]')?.click();
        if (focus) host.querySelector<HTMLButtonElement>('.burndown-days')?.focus();
      };
      mount(false);
    });

    return {
      destroy() {
        dead = true;
        chart?.destroy();
        state?.remove();
        detail?.remove();
      },
    };
  },
};

function mountBurndown(
  host: HTMLElement,
  ctx: PaceContext,
  plan: { bounds: readonly Date[]; nowMs: number; nowInstant: string },
  snaps: readonly HistorySnapshot[],
  setDetail: (el: HTMLElement | null) => void,
  view: { working: readonly boolean[]; only: boolean; controls: readonly HTMLElement[] },
): ChartHandle {
  const fmt = formatNumber;
  const points = burndownSeries(plan, snaps, ctx.view.profile, ctx.visible, view);
  const last = points.length - 1;
  const offDays = view.working.filter((w) => !w).length;
  const shaded = !view.only && offDays > 0 && offDays < view.working.length;
  const reached = points.filter((p) => p.remaining !== null);
  const first = points[0];
  const start = first ? total(first) : 0;
  const ideal = (p: Point): number => start * p.ideal;
  const peak = Math.max(1, start, ...reached.map(total));
  let picked: number | null = null;

  const pts = (n: number): string => `${fmt(n)} pts`;
  const tip = (p: Point): Tip => ({
    title: p.title,
    rows: [
      { label: 'Ready', value: pts(p.remaining?.ready ?? 0), color: READY },
      { label: 'In progress', value: pts(p.remaining?.progress ?? 0), color: PROGRESS },
      { label: 'Blocked or waiting', value: pts(p.remaining?.blocked ?? 0), color: BLOCKED },
      { label: 'Ideal', value: pts(ideal(p)) },
    ],
  });
  const rowLabel = (p: Point): string => {
    const base = p.off ? `${p.label} (non-working)` : p.folded > 0 ? `${p.label} (+${p.folded} non-working)` : p.label;
    return p.sofar ? `${base} (so far)` : base;
  };
  const running = points.some((p) => p.sofar && p.remaining !== null);

  function showDay(p: Point): void {
    picked = p.x;
    chart.redraw();
    const ev = p.events;
    const group = (title: string, list: readonly Mini[]): HTMLElement | null =>
      list.length === 0
        ? null
        : h(
            'div',
            { class: 'burndown-day-group' },
            h('h5', {}, `${title} (${list.length})`),
            h(
              'ul',
              { class: 'burndown-day-list' },
              ...list.map((m) => {
                const card = h(
                  'button',
                  { type: 'button', class: 'burndown-card', title: 'Select this card' },
                  h('span', { class: 'burndown-card-id' }, `#${m.id}`),
                  h('span', { class: 'burndown-card-title' }, m.title),
                  h('span', { class: 'burndown-card-pts' }, pts(m.points)),
                );
                const open = h(
                  'button',
                  { type: 'button', class: 'burndown-open', title: 'Open on the server' },
                  'Open ↗',
                );
                card.addEventListener('click', () => ctx.actions.select(m.id));
                open.addEventListener('click', () => ctx.actions.openItem(m.id));
                return h('li', { class: 'burndown-day-item' }, card, open);
              }),
            ),
          );
    const groups = [
      group('Completed', ev?.completed ?? []),
      group('Added to the sprint', ev?.added ?? []),
      group('Became blocked or waiting', ev?.blocked ?? []),
    ].filter((g): g is HTMLElement => g !== null);
    const close = h('button', { type: 'button', class: 'burndown-day-close', 'aria-label': 'Close the list' }, '×');
    close.addEventListener('click', () => {
      picked = null;
      setDetail(null);
      chart.redraw();
    });
    const span = p.folded > 0 ? 'these days' : 'this day';
    setDetail(
      h(
        'div',
        { class: 'burndown-day', role: 'region', 'aria-label': `Changes on ${p.label}` },
        h('p', { class: 'burndown-day-head' }, p.title, close),
        ...(groups.length > 0
          ? groups
          : [
              h(
                'p',
                { class: 'sprint-muted pace-note' },
                `Nothing completed, added or newly blocked or waiting ${span}.`,
              ),
            ]),
      ),
    );
  }

  const split = 'split into ready, in progress and blocked or waiting';
  const summary = view.only
    ? `Story points remaining at the start of the sprint's first working day and at the end of each of its ${last} ` +
      `working days, ${split}, against the ideal line down to zero. Non-working days are left out: what changed on ` +
      'one counts at the end of the working day before it, where the next working day starts.'
    : `Story points remaining in the sprint at its start and at the end of each of its ${last} days, ${split}, ` +
      `against the ideal line down to zero${shaded ? ', which goes down on working days only; non-working days are shaded' : ''}.`;
  const chart: ChartHandle = mountChart(host, {
    width: ctx.headless?.width,
    summary: `${summary}${running ? ` The last point is as of now, as ${view.only ? 'the next working day has not started' : 'today is not over'}.` : ''} Select a day to list what was completed, added or became blocked or waiting.`,
    height: 260,
    legend: [
      { label: 'Ready', color: READY },
      { label: 'In progress', color: PROGRESS },
      { label: 'Blocked or waiting', color: BLOCKED },
      { label: 'Ideal', color: IDEAL, kind: 'dashed' },
      ...(shaded ? [{ label: 'Non-working day', color: OFF }] : []),
      ...(running ? [{ label: 'So far (dashed edge)', color: 'var(--muted)', kind: 'dashed' as const }] : []),
    ],
    controls: view.controls,
    table: {
      caption: view.only ? 'Story points remaining per working day' : 'Story points remaining per day',
      columns: ['Day', 'Ready', 'In progress', 'Blocked or waiting', 'Remaining', 'Ideal'],
      rows: points.map((p) =>
        p.remaining
          ? [
              rowLabel(p),
              fmt(p.remaining.ready),
              fmt(p.remaining.progress),
              fmt(p.remaining.blocked),
              fmt(total(p)),
              fmt(ideal(p)),
            ]
          : [rowLabel(p), '–', '–', '–', '–', fmt(ideal(p))],
      ),
    },
    draw({ g, width, height, tooltip }) {
      const y = linearScale(peak, height);
      const x = scaleLinear().domain([0, last]).range([0, width]);
      const step = width / last;
      // Behind everything: one light band per non-working day.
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
      const series = [
        { color: READY, values: reached.map((p) => p.remaining?.ready ?? 0) },
        { color: PROGRESS, values: reached.map((p) => p.remaining?.progress ?? 0) },
        { color: BLOCKED, values: reached.map((p) => p.remaining?.blocked ?? 0) },
      ];
      drawStackedArea(g, xs, series, y);
      // The top edge of each layer, so the layers read in both themes.
      let acc = reached.map(() => 0);
      for (const k of series) {
        acc = acc.map((v, i) => v + (k.values[i] ?? 0));
        // Only where the layer has points, so an empty layer leaves no line over the one below.
        const top = acc.map((v, i) => ({ x: xs[i] ?? 0, y: y(v) }));
        for (let i = 0; i + 1 < top.length; i++) {
          if ((k.values[i] ?? 0) > 0 || (k.values[i + 1] ?? 0) > 0) {
            // The segment to a "so far" point is dashed, as the running sprint is in the velocity chart.
            const dashed = reached[i + 1]?.sofar === true;
            drawLine(g, [top[i] as XY, top[i + 1] as XY], { color: k.color, width: 1.5, dashed });
          }
        }
      }
      // Flat over non-working days (all days), straight over working days (working days only).
      drawLine(
        g,
        points.map((p) => ({ x: x(p.x), y: y(ideal(p)) })),
        { color: IDEAL, dashed: true, width: 1.25 },
      );
      if (picked !== null) {
        g.append(s('line', { class: 'burndown-pick', x1: x(picked), x2: x(picked), y1: 0, y2: height }));
      }
      // One focusable column per reached point, over the plot.
      for (const p of reached) {
        const x0 = Math.max(0, x(p.x) - step / 2);
        const x1 = Math.min(width, x(p.x) + step / 2);
        const r = s('rect', { class: 'burndown-hit', x: x0, y: 0, width: x1 - x0, height });
        g.append(r);
        const can = p.events !== null;
        const r0 = p.remaining;
        tooltip.bind(r, tip(p), {
          onActivate: can ? () => showDay(p) : undefined,
          label: `${p.title}: ${fmt(r0?.ready ?? 0)} ready, ${fmt(r0?.progress ?? 0)} in progress, ${fmt(r0?.blocked ?? 0)} blocked or waiting points remaining.${can ? ' List what changed.' : ''}`,
        });
        if (!can) r.style.cursor = 'default';
      }
    },
  });
  return chart;
}
