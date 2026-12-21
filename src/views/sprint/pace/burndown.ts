import { scaleLinear, type ScaleLinear } from 'd3-scale';
import '../../../styles/burndown.css';
import { isAppError } from '../../../api/client';
import type { HistorySnapshot } from '../../../api/generated/HistorySnapshot';
import {
  burndownDays,
  burndownPlan,
  burndownSeries,
  idealLine,
  burndownTotal as total,
  type BurndownMini as Mini,
  type BurndownPoint as Point,
} from '../../../domain/pace/burndown';
import { perDayFlow, type DayFlow } from '../../../domain/pace/perDay';
import {
  scopeChanged,
  scopeChangeText,
  scopeSentence,
  scopeSeries,
  scopeSums,
  signedPoints,
  type ScopeCard,
  type ScopePoint,
} from '../../../domain/pace/scope';
import { sprintStart, usualFrom, usualPlan, usualSentence, type Usual } from '../../../domain/pace/usual';
import type { LegendItem } from '../../shared/chart/legacy/legend';
import { axisLeft } from '../../shared/chart/legacy/axes';
import { mountChart, type ChartHandle, type Plot } from '../../shared/chart/legacy/frame';
import { formatNumber, linearScale } from '../../shared/chart/layout';
import { drawLine, drawStackedArea, type Point as XY } from '../../shared/chart/legacy/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/legacy/tooltip';
import { h } from '../../shared/dom';
import { daysControls, drawDayAxis } from './legacy/days';
import type { Overlay } from './overlays';
import { countsIn } from '../../../domain/pace/input';
import { pointsElsewhere } from './legacy/points-note';
import { historyLine, loadSprintHistory } from './legacy/sprint-history';
import { pointsInput, type PaceChart, type PaceChartView, type PaceContext } from './types';

const READY = 'var(--s-proposed)';
const PROGRESS = 'var(--s-in_progress)';
const BLOCKED = 'var(--blocked)';
const IDEAL = 'var(--fg)';
/** The usual sprint's median line, labelled "usual" at its right end; `.burndown-usual*` in burndown.css. */
const USUAL = 'var(--muted)';
/** Points completed and added per day (#101); `.burndown-bar*` in burndown.css. */
const DONE = 'var(--s-completed)';
const ADDED = 'var(--behind)';
/** The sprint's total scope: a step line over the stack, a marker where it changed (#104); `.burndown-scope*`. */
const SCOPE = 'var(--fg)';
/** At most this many cards per kind in a scope marker's tooltip; the day's list has them all. */
const TIP_CARDS = 6;
/** The per-day bars under the burndown: their height, and the gap above them (px). */
const BARS = 72;
const GAP = 22;
/** The shade of a non-working day, as `.burndown-off` (burndown.css) fills it. */
const OFF = 'var(--off-day)';

/** A card title short enough for a tooltip row. */
function clip(title: string): string {
  return title.length > 36 ? `${title.slice(0, 35)}…` : title;
}

function note(host: HTMLElement, text: string): PaceChartView {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

export const burndown: PaceChart = {
  id: 'sprint-burndown',
  title: 'Sprint burndown',
  wide: true,
  points: true,
  render(host, ctx) {
    const input = pointsInput(ctx);
    const plan = burndownPlan(input);
    if ('note' in plan) return note(host, plan.note);
    const off = pointsElsewhere(host, ctx);
    if (off) return off;
    host.classList.add('burndown');
    let dead = false;
    let stop: (() => void) | null = null;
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

    /** What stands in for the chart of a sprint with no history at all: the message, then why there is no usual sprint. */
    let empty: HTMLElement[] = [];
    /** Draws the chart; `focus` is the control to give the focus back to after the redraw. */
    const mount = (focus: string | null): void => {
      if (!snaps) return;
      for (const e of empty) e.remove();
      empty = [];
      if (snaps.every((x) => x.items.length === 0)) {
        // Every instant holds nothing: a chart would be an empty 0 to 1 plot.
        chart?.destroy();
        chart = null;
        setDetail(null);
        const answers = past;
        const why = answers ? usualFrom(input, sources, answers, [], false, 0) : null;
        empty = [
          h('p', { class: 'burndown-state sprint-muted', role: 'status' }, 'No history for this sprint yet.'),
          ...(why && 'note' in why ? [h('p', { class: 'sprint-muted pace-note burndown-usual-line' }, why.note)] : []),
        ];
        host.append(...empty);
        return;
      }
      const table = host.querySelector('.chart-toggle[aria-controls]')?.getAttribute('aria-pressed') === 'true';
      chart?.destroy();
      setDetail(null);
      // The switch only when it changes something: some days are working days, some are not.
      const { working, switchable, only } = burndownDays(
        calendar,
        plan.bounds,
        ctx.headless?.workingOnly ?? ctx.prefs?.workingOnly ?? false,
      );
      const controls = daysControls(calendar, switchable, only, (src) => ctx.prefs?.toggleWorkingOnly(src));
      const answers = past;
      const base = sprintStart(plan, snaps, input.profile, countsIn(input));
      const usual = (points: readonly Point[]): Usual | null =>
        answers ? usualFrom(input, sources, answers, points, only, base) : null;
      const overlays = new Set<Overlay>(ctx.headless?.overlays ?? ctx.prefs?.overlays ?? []);
      const onToggleOverlay = (o: Overlay): void => {
        ctx.prefs?.toggleOverlay(o);
        mount(`.chart-legend-toggle[data-key="${o}"]`);
      };
      chart = mountBurndown(host, ctx, plan, snaps, setDetail, {
        working,
        only,
        controls,
        usual,
        overlays,
        onToggleOverlay,
      });
      if (table) host.querySelector<HTMLButtonElement>('.chart-toggle[aria-controls]')?.click();
      if (focus) host.querySelector<HTMLButtonElement>(focus)?.focus();
    };

    void Promise.all(sources.map((src) => ctx.history(src.plan.request))).then((res) => {
      if (dead) return;
      past = res.map((r) => (isAppError(r) ? null : r.snapshots));
      mount(null);
    });
    void loadSprintHistory(ctx, plan).then((loaded) => {
      if (dead) return;
      state?.remove();
      state = historyLine(loaded);
      if (state) host.append(state);
      if (!loaded.snapshots) return;
      snaps = loaded.snapshots;
      mount(null);
      // The cumulative flow shares the choice.
      stop =
        ctx.prefs?.onWorkingOnlyChange((source) =>
          mount(source !== null && host.contains(source) ? '.burndown-days' : null),
        ) ?? null;
    });

    return {
      destroy() {
        dead = true;
        stop?.();
        chart?.destroy();
        state?.remove();
        detail?.remove();
        for (const e of empty) e.remove();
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
    /** The overlays drawn: the usual sprint's line, the scope line and markers, the per-day bars. */
    overlays: ReadonlySet<Overlay>;
    onToggleOverlay: (overlay: Overlay) => void;
  },
): ChartHandle {
  const fmt = formatNumber;
  const counts = countsIn(pointsInput(ctx));
  const points = burndownSeries(plan, snaps, ctx.view.profile, counts, view);
  const usual = view.usual(points);
  const flow = perDayFlow(points);
  const flowAt = new Map(flow.map((d) => [d.x, d]));
  const found = usual && !('note' in usual) ? usual : null;
  const showUsual = view.overlays.has('usual');
  const showScope = view.overlays.has('scope');
  const showDays = view.overlays.has('per_day');
  /** The usual sprint when it is drawn. */
  const band = showUsual ? found : null;
  const below = showDays ? GAP + BARS : 0;
  const last = points.length - 1;
  const offDays = view.working.filter((w) => !w).length;
  const shaded = !view.only && offDays > 0 && offDays < view.working.length;
  const reached = points.filter((p) => p.remaining !== null);
  const first = points[0];
  // From the first point with data: a mid-sprint import has none before it.
  const { start, at: idealAt } = idealLine(points);
  const ideal = (p: Point): number => idealAt(p) ?? 0;
  const scope = scopeSeries(plan, snaps, counts, points);
  const scopeOf = (p: Point): ScopePoint | undefined => scope[p.x];
  const scopeTotal = (p: Point): number => scopeOf(p)?.total ?? 0;
  const peak = Math.max(
    1,
    start,
    ...reached.map(total),
    // A little room above the scope line, so it never runs along the top of the plot.
    ...(showScope ? reached.map((p) => scopeTotal(p) * 1.06) : []),
    ...(band?.band.map((b) => band.start * b.median) ?? []),
  );
  /** The usual sprint at a point, in this sprint's points. */
  const usualAt = (p: Point): { median: number; low: number; high: number } | null => {
    const b = found?.band[p.x];
    // To a tenth, as the table shows numbers, so a share of 27.98 points reads 28.
    const r = (share: number): number => Math.round((found?.start ?? start) * share * 10) / 10;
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
      ...(showScope ? [{ label: 'Scope', value: pts(scopeTotal(p)), color: SCOPE }] : []),
    ],
  });
  /** A scope marker's tooltip: what changed the scope that day, card by card. */
  const scopeTip = (p: Point, sp: ScopePoint): Tip => {
    const d = scopeSums(sp);
    const cards = (list: readonly ScopeCard[], value: (c: ScopeCard) => string): Tip['rows'] => [
      ...list.slice(0, TIP_CARDS).map((c) => ({ label: `#${c.id} ${clip(c.title)}`, value: value(c) })),
      ...(list.length > TIP_CARDS ? [{ label: `and ${list.length - TIP_CARDS} more`, value: '' }] : []),
    ];
    return {
      title: p.title,
      rows: [
        { label: 'Scope change', value: scopeChangeText(d) },
        ...(sp.added.length > 0 ? [{ label: 'Added', value: `+${pts(d.added)}`, color: SCOPE }] : []),
        ...cards(sp.added, (c) => `+${pts(c.points)}`),
        ...(sp.removed.length > 0 ? [{ label: 'Removed', value: `−${pts(d.removed)}`, color: SCOPE }] : []),
        ...cards(sp.removed, (c) => `−${pts(c.points)}${c.why === 'moved' ? ' (moved out)' : ' (removed state)'}`),
        ...(sp.reestimated.length > 0
          ? [{ label: 'Re-estimated', value: `${signedPoints(d.reestimated)} pts`, color: SCOPE }]
          : []),
        ...cards(sp.reestimated, (c) => `${signedPoints(c.points)} pts`),
        { label: 'Scope', value: pts(sp.total ?? 0) },
      ],
    };
  };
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
    const group = (
      title: string,
      list: readonly Mini[],
      value = (m: Mini): string => pts(m.points),
    ): HTMLElement | null =>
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
                  h('span', { class: 'burndown-card-pts' }, value(m)),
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
      group(
        'Removed from the sprint',
        scopeOf(p)?.removed ?? [],
        (m) => `−${pts(m.points)}${(m as ScopeCard).why === 'moved' ? ' (moved out)' : ' (removed state)'}`,
      ),
      group('Re-estimated', scopeOf(p)?.reestimated ?? [], (m) => `${signedPoints(m.points)} pts`),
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
                `Nothing completed, added, removed, re-estimated or newly blocked or waiting ${span}.`,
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
      h('strong', { class: 'chip pace-verdict-label' }, st.label),
      ` ${st.rest}.`,
    );
  }
  if (line) host.append(line);
  const n = found?.curves.length ?? 0;
  const usualSummary = band
    ? ` A grey line shows our usual sprint: the median of the last ${n} finished sprints, each scaled to ` +
      `this sprint's ${view.only ? 'working days' : 'days'} and to the points at its start.${band.status ? ` ${usualSentence(band.status)}` : ''}`
    : '';
  const scopeLine = scopeSentence(scope);
  const scopeSummary = !showScope
    ? ''
    : ' A step line shows the total scope of the sprint (open and completed points); a marker shows each day it changed: ' +
      `cards added, removed (moved out or set to a removed state) or re-estimated.${scopeLine ? ` ${scopeLine}` : ''}`;
  const barsSummary = !showDays
    ? ''
    : ' Under it, one bar per day shows the story points completed that day, upward, and the points of the cards ' +
      'added to the sprint, downward.';
  const overlay = (key: Overlay): { on: boolean; onToggle: () => void; key: string } => ({
    on: view.overlays.has(key),
    onToggle: () => view.onToggleOverlay(key),
    key,
  });
  const overlayEntries = (): LegendItem[] => {
    const entries: [Overlay, LegendItem][] = [
      ...(found
        ? [
            [
              'usual',
              { label: `Usual sprint (median of last ${n})`, color: USUAL, kind: 'dotted', group: 'Overlays' },
            ] as [Overlay, LegendItem],
          ]
        : []),
      ['scope', { label: 'Scope', color: SCOPE, kind: 'line', group: 'Overlays' }],
      ['per_day', { label: 'Per day', color: DONE, group: 'Overlays' }],
    ];
    return entries
      .filter(([key]) => !ctx.headless || (key !== 'per_day' && view.overlays.has(key)))
      .map(([key, item]) => (ctx.headless ? item : { ...item, toggle: overlay(key) }));
  };
  const chart: ChartHandle = mountChart(host, {
    width: ctx.headless?.width,
    exportProject: ctx.view.projectName,
    summary: `${summary}${usualSummary}${scopeSummary}${barsSummary}${running ? ` The last point is as of now, as ${view.only ? 'the next working day has not started' : 'today is not over'}.` : ''} Select a day to list what was completed, added, removed, re-estimated or became blocked or waiting.`,
    height: (ctx.headless?.height ?? 260) + below,
    // In rows, so ten entries stay readable: the stack and the day marks, the lines over it, the bars under it.
    legend: [
      { label: 'Ready', color: READY },
      { label: 'In progress', color: PROGRESS },
      { label: 'Blocked or waiting', color: BLOCKED },
      ...(shaded ? [{ label: 'Non-working day', color: OFF }] : []),
      ...(running ? [{ label: 'So far (dashed edge)', color: 'var(--muted)', kind: 'dashed' as const }] : []),
      { label: 'Ideal', color: IDEAL, kind: 'dashed' },
      // The overlays are buttons, off until asked for; an image has no buttons, only the ones drawn.
      ...overlayEntries(),
      ...(showDays
        ? [
            { label: 'Completed', color: DONE, group: 'Per day' },
            { label: 'Added', color: ADDED, group: 'Per day' },
          ]
        : []),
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
        ...(found ? ['Usual', 'Usual range'] : []),
        'Scope',
        'Scope change',
        'Completed',
        'Added',
      ],
      rows: points.map((p) => {
        const u = usualAt(p);
        const usualCells = u ? [fmt(u.median), `${fmt(u.low)}–${fmt(u.high)}`] : [];
        const d = flowAt.get(p.x);
        const dayCells = d && d.completed !== null ? [fmt(d.completed), fmt(d.added ?? 0)] : ['–', '–'];
        const sp = scopeOf(p);
        const scopeCells =
          sp && sp.total !== null ? [fmt(sp.total), p.x === 0 ? '–' : scopeChangeText(scopeSums(sp))] : ['–', '–'];
        return p.remaining
          ? [
              rowLabel(p),
              fmt(p.remaining.ready),
              fmt(p.remaining.progress),
              fmt(p.remaining.blocked),
              fmt(total(p)),
              fmt(ideal(p)),
              ...usualCells,
              ...scopeCells,
              ...dayCells,
            ]
          : [
              rowLabel(p),
              '–',
              '–',
              '–',
              '–',
              idealAt(p) === null ? '–' : fmt(ideal(p)),
              ...usualCells,
              ...scopeCells,
              ...dayCells,
            ];
      }),
    },
    draw({ g, width, height: full, tooltip }) {
      // The burndown on top, the per-day bars under it; the time axis under both.
      const height = full - below;
      const y = linearScale(peak, height);
      const x = scaleLinear().domain([0, last]).range([0, width]);
      const step = width / last;
      // Behind everything: one light band per non-working day.
      if (shaded) {
        for (const p of points) {
          if (!p.off) continue;
          g.append(s('rect', { class: 'burndown-off', x: x(p.x - 1), y: 0, width: step, height }));
          if (showDays) {
            g.append(s('rect', { class: 'burndown-off', x: x(p.x - 1), y: height + GAP, width: step, height: BARS }));
          }
        }
      }
      axisLeft(g, y, width, { unit: 'pts' });
      drawDayAxis(g, x, full, points, step);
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
        points.filter((p) => idealAt(p) !== null).map((p) => ({ x: x(p.x), y: y(ideal(p)) })),
        { color: IDEAL, dashed: true, width: 1.25 },
      );
      // The total scope over the stack: flat through a day, a step at its end where it changed.
      for (let i = 0; showScope && i + 1 < reached.length; i++) {
        const a = reached[i] as Point;
        const b = reached[i + 1] as Point;
        const ya = y(scopeTotal(a));
        drawLine(
          g,
          [
            { x: x(a.x), y: ya },
            { x: x(b.x), y: ya },
            { x: x(b.x), y: y(scopeTotal(b)) },
          ],
          { color: SCOPE, width: 1.75, dashed: b.sofar },
        ).classList.add('burndown-scope');
      }
      if (showScope && reached.length === 1 && first) {
        // Only the start: a short tick, so the legend's "Scope" is on the chart.
        const y0 = y(scopeTotal(first));
        drawLine(
          g,
          [
            { x: 0, y: y0 },
            { x: Math.min(width, step / 3), y: y0 },
          ],
          { color: SCOPE, width: 1.75 },
        );
      }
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
      // A marker where the scope changed, over the columns, with what changed in its tooltip.
      for (const p of reached) {
        const sp = scopeOf(p);
        if (!showScope || !sp || p.x === 0 || !scopeChanged(sp)) continue;
        const cx = x(p.x);
        const cy = y(scopeTotal(p));
        const d = scopeSums(sp);
        const r = 4.5;
        const mark = s('path', {
          class: 'burndown-scope-mark',
          d: `M${cx},${cy - r}L${cx + r},${cy}L${cx},${cy + r}L${cx - r},${cy}Z`,
          fill: SCOPE,
        });
        g.append(mark);
        tooltip.bind(mark, scopeTip(p, sp), {
          onActivate: p.events !== null ? () => showDay(p) : undefined,
          label: `${p.title}: scope ${scopeChangeText(d)}, ${fmt(sp.total ?? 0)} points in the sprint.${p.events !== null ? ' List what changed.' : ''}`,
        });
      }
      if (showDays) drawDays(g, { x, step, width, top: height + GAP, tooltip });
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
