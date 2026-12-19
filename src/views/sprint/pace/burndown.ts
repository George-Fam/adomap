import { scaleLinear, type ScaleLinear } from 'd3-scale';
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
import { perDayFlow, type DayFlow } from '../../../domain/pace/perDay';
import { usualFrom, usualPlan, usualSentence, type Usual } from '../../../domain/pace/usual';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart, type ChartHandle, type Plot } from '../../shared/chart/frame';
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
/** The usual sprint's median line, labelled "usual" at its right end; `.burndown-usual*` in burndown.css. */
const USUAL = 'var(--muted)';
/** Points completed and added per day (#101); `.burndown-bar*` in burndown.css. */
const DONE = 'var(--s-completed)';
const ADDED = 'var(--behind)';
/** The per-day bars under the burndown: their height, and the gap above them (px). */
const BARS = 72;
const GAP = 22;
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
    const input = paceInput(ctx);
    const plan = burndownPlan(input);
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
    // The usual sprint's finished sprints, asked for at once with the sprint's own history (each one
    // the request its own burndown sends, so shared and cached), drawn when they are in.
    const sources = usualPlan(input);
    let past: (readonly HistorySnapshot[] | null)[] | null = null;
    let snaps: readonly HistorySnapshot[] | null = null;
    const { calendar } = ctx.view;

    const mount = (focus: boolean): void => {
      if (!snaps) return;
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
        controls.push(h('span', { class: 'sprint-muted burndown-calendar' }, 'No team working days: every day counts'));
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
      const answers = past;
      const usual = (points: readonly Point[]): Usual | null =>
        answers ? usualFrom(input, sources, answers, points, only) : null;
      chart = mountBurndown(host, ctx, plan, snaps, setDetail, { working, only, controls, usual });
      if (table) host.querySelector<HTMLButtonElement>('.chart-toggle[aria-controls]')?.click();
      if (focus) host.querySelector<HTMLButtonElement>('.burndown-days')?.focus();
    };

    void Promise.all(sources.map((src) => ctx.history(src.plan.request))).then((res) => {
      if (dead) return;
      past = res.map((r) => (isAppError(r) ? null : r.snapshots));
      mount(false);
    });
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
      snaps = res.snapshots;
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
  view: {
    working: readonly boolean[];
    only: boolean;
    controls: readonly HTMLElement[];
    /** The usual sprint for these points; null while its history loads. */
    usual: (points: readonly Point[]) => Usual | null;
  },
): ChartHandle {
  const fmt = formatNumber;
  const points = burndownSeries(plan, snaps, ctx.view.profile, ctx.visible, view);
  const usual = view.usual(points);
  const flow = perDayFlow(points);
  const flowAt = new Map(flow.map((d) => [d.x, d]));
  const band = usual && !('note' in usual) ? usual : null;
  const last = points.length - 1;
  const offDays = view.working.filter((w) => !w).length;
  const shaded = !view.only && offDays > 0 && offDays < view.working.length;
  const reached = points.filter((p) => p.remaining !== null);
  const first = points[0];
  const start = first ? total(first) : 0;
  const ideal = (p: Point): number => start * p.ideal;
  const peak = Math.max(1, start, ...reached.map(total), ...(band?.band.map((b) => start * b.median) ?? []));
  /** The usual sprint at a point, in this sprint's points. */
  const usualAt = (p: Point): { median: number; low: number; high: number } | null => {
    const b = band?.band[p.x];
    // To a tenth, as the table shows numbers, so a share of 27.98 points reads 28.
    const r = (share: number): number => Math.round(start * share * 10) / 10;
    return b ? { median: r(b.median), low: r(b.low), high: r(b.high) } : null;
  };
  let picked: number | null = null;

  const pts = (n: number): string => `${fmt(n)} pts`;
  const tip = (p: Point): Tip => ({
    title: p.title,
    rows: [
      { label: 'Ready', value: pts(p.remaining?.ready ?? 0), color: READY },
      { label: 'In progress', value: pts(p.remaining?.progress ?? 0), color: PROGRESS },
      { label: 'Blocked or waiting', value: pts(p.remaining?.blocked ?? 0), color: BLOCKED },
      { label: 'Ideal', value: pts(ideal(p)) },
      ...usualRow(p),
    ],
  });
  function usualRow(p: Point): Tip['rows'] {
    const u = usualAt(p);
    return u
      ? [
          { label: 'Usual sprint', value: pts(u.median), color: USUAL },
          { label: 'Usual range', value: `${fmt(u.low)}–${fmt(u.high)} pts` },
        ]
      : [];
  }
  const rowLabel = (p: Point): string => {
    const base = p.off ? `${p.label} (non-working)` : p.folded > 0 ? `${p.label} (+${p.folded} non-working)` : p.label;
    return p.sofar ? `${base} (so far)` : base;
  };
  const running = points.some((p) => p.sofar && p.remaining !== null);
  const dayTip = (p: Point, d: DayFlow): Tip => ({
    title: p.title,
    rows: [
      { label: 'Completed', value: pts(d.completed ?? 0), color: DONE },
      { label: 'Added to the sprint', value: pts(d.added ?? 0), color: ADDED },
    ],
  });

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
  // The status line above the chart: how this sprint compares with the usual one, or why there is none.
  let line: HTMLElement | null = null;
  if (usual === null) {
    line = h(
      'p',
      { class: 'sprint-muted pace-note burndown-usual-line' },
      'Loading the last sprints for the usual pace…',
    );
  } else if ('note' in usual) {
    line = h('p', { class: 'sprint-muted pace-note burndown-usual-line' }, usual.note);
  } else if (usual.status) {
    const st = usual.status;
    line = h(
      'p',
      { class: `pace-verdict burndown-usual-line burndown-usual-${st.pace}` },
      h('strong', { class: 'pace-verdict-label' }, st.label),
      ` ${st.rest}.`,
    );
  }
  if (line) host.append(line);
  const n = band?.curves.length ?? 0;
  const usualSummary = band
    ? ` A grey line shows our usual sprint: the median of the last ${n} finished sprints, each scaled to ` +
      `this sprint's ${view.only ? 'working days' : 'days'} and to the points at its start.${band.status ? ` ${usualSentence(band.status)}` : ''}`
    : '';
  const barsSummary =
    ' Under it, one bar per day shows the story points completed that day, upward, and the points of the cards ' +
    'added to the sprint, downward.';
  const chart: ChartHandle = mountChart(host, {
    width: ctx.headless?.width,
    summary: `${summary}${usualSummary}${barsSummary}${running ? ` The last point is as of now, as ${view.only ? 'the next working day has not started' : 'today is not over'}.` : ''} Select a day to list what was completed, added or became blocked or waiting.`,
    height: 260 + GAP + BARS,
    legend: [
      { label: 'Ready', color: READY },
      { label: 'In progress', color: PROGRESS },
      { label: 'Blocked or waiting', color: BLOCKED },
      { label: 'Ideal', color: IDEAL, kind: 'dashed' },
      ...(band ? [{ label: `Usual sprint (median of last ${n})`, color: USUAL, kind: 'dotted' as const }] : []),
      ...(shaded ? [{ label: 'Non-working day', color: OFF }] : []),
      { label: 'Completed per day', color: DONE },
      { label: 'Added per day', color: ADDED },
      ...(running ? [{ label: 'So far (dashed edge)', color: 'var(--muted)', kind: 'dashed' as const }] : []),
    ],
    controls: view.controls,
    table: {
      caption: view.only ? 'Story points remaining per working day' : 'Story points remaining per day',
      columns: [
        'Day',
        'Ready',
        'In progress',
        'Blocked or waiting',
        'Remaining',
        'Ideal',
        ...(band ? ['Usual', 'Usual range'] : []),
        'Completed',
        'Added',
      ],
      rows: points.map((p) => {
        const u = usualAt(p);
        const usualCells = u ? [fmt(u.median), `${fmt(u.low)}–${fmt(u.high)}`] : [];
        const d = flowAt.get(p.x);
        const dayCells = d && d.completed !== null ? [fmt(d.completed), fmt(d.added ?? 0)] : ['–', '–'];
        return p.remaining
          ? [
              rowLabel(p),
              fmt(p.remaining.ready),
              fmt(p.remaining.progress),
              fmt(p.remaining.blocked),
              fmt(total(p)),
              fmt(ideal(p)),
              ...usualCells,
              ...dayCells,
            ]
          : [rowLabel(p), '–', '–', '–', '–', fmt(ideal(p)), ...usualCells, ...dayCells];
      }),
    },
    draw({ g, width, height: full, tooltip }) {
      // The burndown on top, the per-day bars under it; the time axis under both.
      const height = full - GAP - BARS;
      const y = linearScale(peak, height);
      const x = scaleLinear().domain([0, last]).range([0, width]);
      const step = width / last;
      // Behind everything: one light band per non-working day.
      if (shaded) {
        for (const p of points) {
          if (!p.off) continue;
          g.append(s('rect', { class: 'burndown-off', x: x(p.x - 1), y: 0, width: step, height }));
          g.append(s('rect', { class: 'burndown-off', x: x(p.x - 1), y: height + GAP, width: step, height: BARS }));
        }
      }
      axisLeft(g, y, width, { unit: 'pts' });
      const every = Math.max(1, Math.ceil(46 / Math.max(1, step)));
      // Marks on the day boundaries (where the points are), each day's date in the middle of its column
      // (where its bar is): a point is the end of the day to its left.
      axisBottom(g, x, full, { tickValues: points.map((p) => p.x), format: () => '' });
      for (const p of points) {
        if (!p.day || (p.x - 1) % every !== 0) continue;
        g.append(
          s(
            'text',
            { class: 'chart-tick', x: x(p.x - 0.5), y: full + 18, 'text-anchor': 'middle' },
            `${p.day.getDate()} ${MONTHS[p.day.getMonth()] ?? ''}`,
          ),
        );
      }
      const xs = reached.map((p) => x(p.x));
      const series = [
        { color: READY, values: reached.map((p) => p.remaining?.ready ?? 0) },
        { color: PROGRESS, values: reached.map((p) => p.remaining?.progress ?? 0) },
        { color: BLOCKED, values: reached.map((p) => p.remaining?.blocked ?? 0) },
      ];
      drawStackedArea(g, xs, series, y);
      // The usual sprint's median over the layers, under their own edges, "usual" at its right end.
      if (band) {
        drawLine(
          g,
          points.map((p) => ({ x: x(p.x), y: y(usualAt(p)?.median ?? 0) })),
          { color: USUAL, width: 2 },
        ).classList.add('burndown-usual-median');
        const end = points.at(-1);
        if (end) {
          g.append(
            s(
              'text',
              {
                class: 'chart-value burndown-usual-label',
                x: width - 2,
                y: y(usualAt(end)?.median ?? 0) - 6,
                'text-anchor': 'end',
              },
              'usual',
            ),
          );
        }
      }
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
      drawDays(g, { x, step, width, top: height + GAP, tooltip });
    },
  });
  /** The per-day bars, `BARS` px tall from `top`: completed above the zero line, added below it. */
  function drawDays(
    g: SVGGElement,
    o: { x: ScaleLinear<number, number>; step: number; width: number; top: number; tooltip: Plot['tooltip'] },
  ): void {
    const { x, step, top } = o;
    const most = (k: 'completed' | 'added'): number => Math.max(0, ...flow.map((d) => d[k] ?? 0));
    const up = most('completed');
    const down = most('added');
    // Room for the values over and under the bars when the days are wide enough to show them.
    const label = step >= 26;
    const pad = label ? 11 : 0;
    const yb = scaleLinear()
      .domain([-down, up > 0 || down > 0 ? up : 1])
      .range([top + BARS - (down > 0 ? pad : 0), top + (up > 0 ? pad : 0)]);
    const zero = yb(0);
    // The unit; the values at the ends of the scale when the bars carry none; the zero line across.
    g.append(s('text', { class: 'chart-unit', x: 0, y: top - 6, 'text-anchor': 'start' }, 'pts per day'));
    if (!label) {
      for (const [v, at, dy] of [
        [up, yb(up), '0.7em'],
        [down, yb(-down), '0em'],
      ] as const) {
        if (v > 0) g.append(s('text', { class: 'chart-tick', x: -8, y: at, dy, 'text-anchor': 'end' }, fmt(v)));
      }
    }
    g.append(s('line', { class: 'chart-axis-line', x1: 0, x2: o.width, y1: zero, y2: zero }));
    const bw = Math.max(2, Math.min(28, step * 0.62));
    for (const d of flow) {
      const p = points[d.x];
      if (!p || d.completed === null) continue;
      const mid = x(d.x) - step / 2;
      if (picked === d.x) {
        g.append(s('rect', { class: 'burndown-bar-pick', x: x(d.x - 1), y: top, width: step, height: BARS }));
      }
      const bar = (v: number, kind: 'completed' | 'added'): void => {
        if (v <= 0) return;
        const y0 = kind === 'completed' ? yb(v) : zero;
        const h0 = Math.abs(yb(v * (kind === 'completed' ? 1 : -1)) - zero);
        const color = kind === 'completed' ? DONE : ADDED;
        g.append(
          s('rect', {
            class: `burndown-bar burndown-bar-${kind}${d.sofar ? ' burndown-bar-sofar' : ''}`,
            x: mid - bw / 2,
            y: y0,
            width: bw,
            height: Math.max(1, h0),
            rx: Math.min(2, bw / 4),
            fill: color,
            stroke: color,
          }),
        );
        if (label) {
          const ty = kind === 'completed' ? y0 - 3 : y0 + h0 + 10;
          g.append(
            s('text', { class: 'chart-tick burndown-bar-value', x: mid, y: ty, 'text-anchor': 'middle' }, fmt(v)),
          );
        }
      };
      bar(d.completed, 'completed');
      bar(d.added ?? 0, 'added');
      // One focusable column per day, over the bars.
      const r = s('rect', { class: 'burndown-hit burndown-bar-hit', x: x(d.x - 1), y: top, width: step, height: BARS });
      g.append(r);
      const can = p.events !== null;
      o.tooltip.bind(r, dayTip(p, d), {
        onActivate: can ? () => showDay(p) : undefined,
        label: `${p.title}: ${fmt(d.completed)} points completed, ${fmt(d.added ?? 0)} points added.${can ? ' List what changed.' : ''}`,
      });
    }
  }

  return {
    redraw: () => chart.redraw(),
    destroy() {
      line?.remove();
      chart.destroy();
    },
  };
}
