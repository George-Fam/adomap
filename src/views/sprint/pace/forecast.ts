import { isAppError } from '../../../api/client';
import {
  day,
  forecastEnd,
  forecastFrom,
  forecastItem,
  forecastNow,
  forecastOutcome,
  forecastPlan,
  forecastPrecheck,
  forecastSentence,
  lastDay,
  type ItemScope,
  type Forecast as Drawn,
} from '../../../domain/pace/forecast';
import type { FutureSprint } from '../../../domain/pace/monteCarlo';
import { h } from '../../shared/dom';
import { axisBottom, axisLeft } from '../../shared/chart/legacy/axes';
import { mountChart, type ChartHandle } from '../../shared/chart/legacy/frame';
import { formatNumber, linearScale, timeScale } from '../../shared/chart/layout';
import { drawArea, drawDots, drawLine, drawVRule } from '../../shared/chart/legacy/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/legacy/tooltip';
import { pointsElsewhere } from './legacy/points-note';
import { pointsInput, type PaceChart, type PaceChartView, type PaceContext } from './types';

/** Past this many forecast sprints the median line has no per-sprint markers. */
const MAX_MARKED = 16;

const REMAINING = 'var(--accent)';
const FORECAST = 'var(--forecast)';
const RULE = 'var(--muted)';

function note(host: HTMLElement, text: string): PaceChartView {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

function render(host: HTMLElement, ctx: PaceContext, d: Drawn): ChartHandle {
  const { points, sim, future } = d;
  const fmt = formatNumber;
  /** Forecast values in whole points: the simulation's decimals are not information. */
  const pts = (n: number): string => String(Math.round(n));
  const { now, left } = forecastNow(d);
  const horizon = sim ? sim.bands.length - 1 : 0;
  const sprintAt = (k: number): FutureSprint | undefined => future[k - 1];
  const endOf = (k: number): number => forecastEnd(d, k);
  const outcome = (k: number | null): string => forecastOutcome(d, k);

  // The one-line answer, under the chart (beside velocity, the two plots stay aligned).
  const sentence = forecastSentence(d);
  const line = h('p', { class: 'pace-forecast-line' }, sentence);
  const notes = [...d.notes, ...d.warnings].map((w) => h('p', { class: 'sprint-muted pace-note' }, w));
  const tipOf = (p: Drawn['points'][number], i: number): Tip => {
    const prev = points[i - 1];
    const rows: Tip['rows'][number][] = [{ label: 'Remaining', value: `${fmt(p.remaining)} pts`, color: REMAINING }];
    if (prev) {
      const delta = p.remaining - prev.remaining;
      rows.push({ label: `Change since ${day(prev.b.at, now)}`, value: `${delta > 0 ? '+' : ''}${fmt(delta)} pts` });
    }
    return { title: `${p.b.label}, ${day(p.b.at, now)}`, rows };
  };
  const tipOfSprint = (k: number): Tip => {
    const f = sprintAt(k);
    const b = sim?.bands[k];
    return {
      title: `End of ${f?.name ?? ''}, ${day(lastDay(endOf(k)), now)}${f?.extrapolated ? ' (extrapolated)' : ''}`,
      rows: [
        { label: 'Remaining, median', value: `${pts(b?.mid ?? 0)} pts`, color: FORECAST },
        { label: 'Likely range', value: `${pts(b?.low ?? 0)} to ${pts(b?.high ?? 0)} pts` },
        { label: 'Runs done by then', value: `${Math.round((sim?.doneBy[k] ?? 0) * 100)}%` },
      ],
    };
  };

  // The whole project with its teams: the past points are the default team's sprint starts.
  const sprintsOf = d.sprintsOf ? ` of ${d.sprintsOf}` : '';
  const historyRows = points.map((p) => [p.b.label, day(p.b.at, now), fmt(p.remaining), '', '']);
  const forecastRows = sim
    ? sim.bands.slice(1).map((b, i) => {
        const k = i + 1;
        const f = sprintAt(k);
        return [
          `End of ${f?.name ?? ''}${f?.extrapolated ? ' (extrapolated)' : ''}`,
          day(lastDay(endOf(k)), now),
          pts(b.mid),
          `${pts(b.low)} to ${pts(b.high)}`,
          `${Math.round((sim.doneBy[k] ?? 0) * 100)}%`,
        ];
      })
    : [];

  const chart = mountChart(host, {
    width: ctx.headless?.width,
    exportProject: ctx.view.projectName,
    summary:
      `Remaining story points of ${d.item ? d.item.label : d.filtered ? 'the backlog with the current filters' : 'the whole backlog'} at the start of each of the last ${points.length - 1} sprints${sprintsOf} and now` +
      (sim ? `, then the forecast: ${sentence}` : `. ${sentence}`),
    height: 260,
    margin: { right: 20 },
    legend: [
      {
        label:
          (d.item
            ? `Remaining, ${d.item.label}`
            : d.filtered
              ? 'Remaining, with the current filters'
              : 'Remaining, whole backlog') + (d.sprintsOf ? `, at ${d.sprintsOf}'s sprint starts` : ''),
        color: REMAINING,
      },
      ...(sim
        ? [
            { label: 'Forecast, median of runs', color: FORECAST, kind: 'dashed' as const },
            { label: 'Likely range (15% to 85% of runs)', color: FORECAST, kind: 'outline' as const },
          ]
        : []),
    ],
    table: {
      caption: sim
        ? `Remaining story points, then the forecast: the median and the 15% to 85% range of ${sim.runs.toLocaleString('en')} runs over ${sim.sample} sprint velocities`
        : 'Remaining story points',
      columns: ['When', 'Date', 'Remaining pts', 'Likely range pts', 'Runs done'],
      rows: [...historyRows, ...forecastRows],
    },
    draw({ g, width, height, tooltip }) {
      const start = points[0]?.b.at ?? now;
      const end = Math.max(now + 1, endOf(horizon));
      const x = timeScale(new Date(start), new Date(end), width);
      const top = Math.max(1, ...points.map((p) => p.remaining), ...(sim?.bands.map((b) => b.high) ?? []));
      const y = linearScale(top, height);
      axisLeft(g, y, width, { unit: 'pts' });
      axisBottom(g, x, height);

      // History: area and line through the boundaries.
      const xy = points.map((p) => ({ x: x(p.b.at), y: y(p.remaining) }));
      drawArea(
        g,
        xy.map((p) => ({ x: p.x, y0: y(0), y1: p.y })),
        { color: REMAINING },
      );
      drawLine(g, xy, { color: REMAINING });

      // Forecast: the band, the median, the outcome rules.
      if (sim && left > 0) {
        const ks = sim.bands.map((_, k) => k);
        drawArea(
          g,
          ks.map((k) => ({ x: x(endOf(k)), y0: y(sim.bands[k]?.low ?? 0), y1: y(sim.bands[k]?.high ?? 0) })),
          { color: FORECAST, opacity: 0.2 },
        );
        drawLine(
          g,
          ks.map((k) => ({ x: x(endOf(k)), y: y(sim.bands[k]?.mid ?? 0) })),
          { color: FORECAST, dashed: true },
        );
      }
      drawVRule(g, { x: x(now), height, color: RULE, label: 'now', anchor: 'middle' });
      if (sim && left > 0) {
        const same = sim.done50 === sim.done85;
        const x50 = sim.done50 === null ? null : x(endOf(sim.done50));
        const x85 = sim.done85 === null ? null : x(endOf(sim.done85));
        // Labels are about 30 px wide: one label for both rules when they are too close.
        const close = !same && x50 !== null && x85 !== null && x85 - x50 < 24;
        const outcomes: { k: number | null; pct: string; label?: string }[] = [
          { k: same ? null : sim.done50, pct: '50%', label: close ? undefined : '50%' },
          { k: sim.done85, pct: same ? '50% and 85%' : '85%', label: same ? '50% / 85%' : close ? '50-85%' : '85%' },
        ];
        for (const { k, pct, label } of outcomes) {
          if (k === null) continue;
          const cx = x(endOf(k));
          let anchor: 'start' | 'middle' | 'end' = cx > width - 30 ? 'end' : 'middle';
          if (pct === '50%' && x85 !== null && x85 - cx < 44) anchor = 'end';
          else if (cx - x(now) < 34) anchor = 'start';
          const rule = drawVRule(g, { x: cx, height, color: FORECAST, label, anchor });
          // A wider, invisible target, so the thin rule is easy to point at.
          rule.prepend(s('rect', { x: cx - 6, y: -18, width: 12, height: height + 18, fill: 'transparent' }));
          tooltip.bind(rule, {
            title: `${pct} likely done by ${outcome(k)}`,
            rows: [
              { label: 'Runs done by then', value: `${Math.round((sim.doneBy[k] ?? 0) * 100)}%`, color: FORECAST },
            ],
          });
        }
        if (horizon <= MAX_MARKED) {
          const dots = drawDots(
            g,
            sim.bands.slice(1).map((b, i) => ({ x: x(endOf(i + 1)), y: y(b.mid) })),
            FORECAST,
            3,
          );
          dots.forEach((dot, i) => tooltip.bind(dot, tipOfSprint(i + 1)));
        }
      }
      const dots = drawDots(g, xy, REMAINING);
      dots.forEach((dot, i) => {
        const p = points[i];
        if (!p) return;
        const sprint = p.b.sprint;
        tooltip.bind(
          dot,
          tipOf(p, i),
          sprint === null || d.item
            ? {}
            : {
                onActivate: () => ctx.selectSprint(sprint),
                label: `${p.b.label}: ${fmt(p.remaining)} points remaining. Open this sprint.`,
              },
        );
      });
    },
  });
  host.append(line, ...notes);
  return {
    redraw: chart.redraw,
    destroy() {
      chart.destroy();
      line.remove();
      for (const n of notes) n.remove();
    },
  };
}

/** The forecast chart of the whole backlog, or of one work item's descendants (`item`). */
export function forecastChart(item?: ItemScope): PaceChart {
  return {
    id: 'forecast',
    title: item ? `Forecast: ${item.label}` : 'Full burndown and forecast',
    points: true,
    render: (host, ctx) => renderForecast(host, ctx, item),
  };
}

export const forecast: PaceChart = forecastChart();

function renderForecast(host: HTMLElement, ctx: PaceContext, item?: ItemScope): PaceChartView {
  const input = pointsInput(ctx);
  const plan = forecastPlan(input);
  const why = forecastPrecheck(input, plan);
  if (why) return note(host, why);
  const off = pointsElsewhere(host, ctx);
  if (off) return off;
  const loading = h('p', { class: 'sprint-muted pace-note' }, 'Loading the backlog history…');
  host.append(loading);
  let view: { destroy(): void } | null = null;
  let alive = true;
  void ctx.history({ instants: plan.boundaries.map((b) => b.instant), iteration: null }).then((result) => {
    if (!alive) return;
    loading.remove();
    if (isAppError(result)) {
      view = note(host, `Could not load the backlog history: ${result.message}`);
      return;
    }
    const d = item ? forecastItem(input, plan, result, item) : forecastFrom(input, plan, result);
    view = 'note' in d ? note(host, d.note) : render(host, ctx, d);
  });
  return {
    destroy() {
      alive = false;
      loading.remove();
      view?.destroy();
    },
  };
}
