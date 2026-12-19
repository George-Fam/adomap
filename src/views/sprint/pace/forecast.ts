import { isAppError } from '../../../api/client';
import type { HistoryResult } from '../../../api/generated/HistoryResult';
import { columnEnd, columnStart, currentIndex, time } from '../../../domain/sprints';
import { h } from '../../shared/dom';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart, type ChartHandle } from '../../shared/chart/frame';
import { formatNumber, linearScale, timeScale } from '../../shared/chart/layout';
import { drawArea, drawDots, drawLine, drawVRule } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { sprintIndices, summarize, velocities, type Summary, type Velocity } from '../model';
import { futureSprints, simulate, type FutureSprint, type Simulation } from './monteCarlo';
import type { PaceChart, PaceChartView, PaceContext } from './types';

/** How many finished sprints the burndown goes back, and the forecast draws from. */
const LAST = 8;
/** Fewer finished sprints than this: no chart, a note. */
const MIN_SPRINTS = 3;
const RUNS = 2000;
/** Any fixed seed: the same data gives the same forecast, in screenshots and tests. */
const SEED = 98;
/** Past this many forecast sprints the median line has no per-sprint markers. */
const MAX_MARKED = 16;

const REMAINING = 'var(--accent)';
const FORECAST = 'var(--s-resolved)';
const RULE = 'var(--muted)';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A point of the burndown: a sprint start (or the end of the last one), or now. */
interface Boundary {
  label: string;
  at: number;
  /** Canonical instant, as the history answer names it. */
  instant: string;
  /** The sprint this boundary opens (an index into the columns), if any. */
  sprint: number | null;
}

interface Plan {
  boundaries: Boundary[];
  /** Finished sprints' velocities, last `LAST`, in column order. */
  sample: Velocity[];
}

/** `YYYY-MM-DDTHH:MM:SSZ`, the form the history answer uses. */
function canonical(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
}

/** `5 Jun`, with the year when it is not the year of `ref`. */
function day(ms: number, ref: number): string {
  const d = new Date(ms);
  const y = d.getFullYear() === new Date(ref).getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}${y}`;
}

/** The last day of a sprint whose first instant after it is `end`. */
function lastDay(end: number): number {
  const d = new Date(end);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime();
}

/** Velocities of the finished sprints and the instants to fetch, from the Sprint view's model. */
function plan(ctx: PaceContext): Plan {
  const { model, profile, asOf } = ctx.view;
  const perSprint = new Map<number, Summary>();
  // The cards the Sprint view's filters show, as the velocity chart counts them.
  for (const i of sprintIndices(model.columns)) {
    const items = model.groups.flatMap((g) => g.cells[i] ?? []).filter((it) => ctx.visible(it.id));
    perSprint.set(i, summarize(items, model.columns[i]?.finish ?? null, profile));
  }
  const sample = velocities(model.columns, perSprint, asOf, ctx.sprint, true)
    .filter((v) => columnStart(model.columns[v.index] ?? { start: null }) !== null)
    .slice(-LAST);
  const now = time(asOf) ?? Date.now();
  const boundaries: Boundary[] = [];
  const add = (label: string, at: number | null, sprint: number | null): void => {
    const prev = boundaries.at(-1);
    if (at === null || at > now || (prev && at <= prev.at)) return;
    boundaries.push({ label, at, instant: canonical(at), sprint });
  };
  for (const v of sample) add(`Start of ${v.name}`, columnStart(model.columns[v.index] ?? { start: null }), v.index);
  const cur = currentIndex(model.columns, asOf);
  const curCol = model.columns[cur];
  const last = sample.at(-1);
  if (curCol) add(`Start of ${curCol.name}`, columnStart(curCol), cur);
  else if (last) add(`End of ${last.name}`, columnEnd(model.columns[last.index] ?? { finish: null }), null);
  // "Now" only when it is not the boundary just added (a few minutes after a sprint start).
  const prev = boundaries.at(-1);
  if (!prev || now - prev.at > 3_600_000)
    boundaries.push({ label: 'Now', at: now, instant: canonical(now), sprint: null });
  return { boundaries, sample };
}

function note(host: HTMLElement, text: string): PaceChartView {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

interface Drawn {
  points: { b: Boundary; remaining: number }[];
  sim: Simulation | null;
  future: FutureSprint[];
  lengthDays: number;
  sample: Velocity[];
  /** From the history answer, shown under the sentence. */
  warnings: string[];
  /** Whether the Sprint view's filters hide cards: the numbers are theirs. */
  filtered: boolean;
}

/** Whether the Sprint view's filters hide any card of the workspace. */
function filtered(ctx: PaceContext): boolean {
  return ctx.view.model.groups.some((g) => g.cells.some((cell) => cell.some((it) => !ctx.visible(it.id))));
}

/**
 * Remaining points at each boundary: open (not completed, not removed) items at the card level,
 * those the Sprint view's filters show.
 */
function remainingAt(ctx: PaceContext, result: HistoryResult, boundaries: Boundary[]): Drawn['points'] | null {
  const { model, profile } = ctx.view;
  const types = new Set(profile.levels[model.cardLevel]?.types ?? []);
  const byInstant = new Map(result.snapshots.map((snap) => [snap.instant, snap]));
  let pointed = false;
  const out: Drawn['points'] = [];
  for (const b of boundaries) {
    const snap = byInstant.get(b.instant);
    if (!snap) continue;
    let remaining = 0;
    for (const it of snap.items) {
      if (!types.has(it.item_type) || it.points === null || !ctx.visible(it.id)) continue;
      pointed = true;
      if (it.state_category !== 'completed' && it.state_category !== 'removed') remaining += it.points;
    }
    out.push({ b, remaining });
  }
  return pointed ? out : null;
}

function render(host: HTMLElement, ctx: PaceContext, d: Drawn): ChartHandle {
  const { points, sim, future, sample } = d;
  const fmt = formatNumber;
  /** Forecast values in whole points: the simulation's decimals are not information. */
  const pts = (n: number): string => String(Math.round(n));
  const nowPoint = points.at(-1);
  const now = nowPoint?.b.at ?? 0;
  const left = nowPoint?.remaining ?? 0;
  const horizon = sim ? sim.bands.length - 1 : 0;
  const sprintAt = (k: number): FutureSprint | undefined => future[k - 1];
  const endOf = (k: number): number => (k === 0 ? now : (sprintAt(k)?.end ?? now));
  const outcome = (k: number | null): string => {
    if (k === null) return 'not within 100 sprints';
    const f = sprintAt(k);
    return f ? `${f.name} (ends ${day(lastDay(f.end), now)})` : '';
  };
  const extrapolated = future.slice(0, horizon).find((f) => f.extrapolated);

  // The one-line answer, under the chart (beside velocity, the two plots stay aligned).
  let sentence: string;
  const scope = d.filtered ? ' with the current filters' : '';
  if (left <= 0) {
    sentence = d.filtered
      ? 'Nothing left with the current filters: every story point shown is done.'
      : 'Nothing left: every story point of the backlog is done.';
  } else if (!sim) sentence = `No forecast: no points were done in the last ${sample.length} finished sprints${scope}.`;
  else {
    sentence =
      `${fmt(left)} pts left${scope}. At the pace of the last ${sim.sample} sprints (${sim.runs.toLocaleString('en')} simulated runs): ` +
      `50% likely done by ${outcome(sim.done50)}, 85% likely by ${outcome(sim.done85)}.`;
    if (extrapolated) sentence += ` From ${extrapolated.name} on, dates assume the usual ${d.lengthDays}-day sprint.`;
  }
  const line = h('p', { class: 'pace-forecast-line' }, sentence);
  const notes = d.warnings.map((w) => h('p', { class: 'sprint-muted pace-note' }, w));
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
    summary:
      `Remaining story points of ${d.filtered ? 'the backlog with the current filters' : 'the whole backlog'} at the start of each of the last ${points.length - 1} sprints and now` +
      (sim ? `, then the forecast: ${sentence}` : `. ${sentence}`),
    height: 260,
    margin: { right: 20 },
    legend: [
      { label: d.filtered ? 'Remaining, with the current filters' : 'Remaining, whole backlog', color: REMAINING },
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
      axisBottom(g, x, height, { ticks: Math.max(2, Math.floor(width / 90)) });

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
          sprint === null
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

export const forecast: PaceChart = {
  id: 'forecast',
  title: 'Full burndown and forecast',
  render(host, ctx) {
    if (!ctx.usePoints) return note(host, 'The full burndown needs story points; this profile has no points field.');
    const { boundaries, sample } = plan(ctx);
    if (sample.length < MIN_SPRINTS) {
      return note(
        host,
        `The full burndown and forecast need ${MIN_SPRINTS} finished sprints with dates; there ${sample.length === 1 ? 'is' : 'are'} ${sample.length}.`,
      );
    }
    const loading = h('p', { class: 'sprint-muted pace-note' }, 'Loading the backlog history…');
    host.append(loading);
    let view: { destroy(): void } | null = null;
    let alive = true;
    void ctx.history({ instants: boundaries.map((b) => b.instant), iteration: null }).then((result) => {
      if (!alive) return;
      loading.remove();
      if (isAppError(result)) {
        view = note(host, `Could not load the backlog history: ${result.message}`);
        return;
      }
      const points = remainingAt(ctx, result, boundaries);
      if (!points || points.length < 2) {
        view = note(host, 'No story points in the backlog history.');
        return;
      }
      const { sprints, firstFraction, lengthDays } = futureSprints(ctx.view.model.columns, ctx.view.asOf, 100);
      const left = points.at(-1)?.remaining ?? 0;
      const sim =
        left > 0
          ? simulate(
              left,
              sample.map((v) => v.value),
              { runs: RUNS, seed: SEED, maxSprints: 100, firstFraction },
            )
          : null;
      view = render(host, ctx, {
        points,
        sim,
        future: sprints,
        lengthDays,
        sample,
        warnings: result.warnings,
        filtered: filtered(ctx),
      });
    });
    return {
      destroy() {
        alive = false;
        loading.remove();
        view?.destroy();
      },
    };
  },
};
