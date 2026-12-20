/**
 * Pure chart geometry: scales with the app's conventions, bar layout, tick thinning and tooltip
 * placement. No DOM, so it is unit-tested (`layout.test.ts`).
 */
import { scaleBand, scaleLinear, scaleTime, type ScaleBand, type ScaleLinear, type ScaleTime } from 'd3-scale';
import { timeDay } from 'd3-time';
import { DAY } from '../../../domain/sprints';

export { formatNumber } from '../../../domain/pace/stats';

/**
 * Series colours, as CSS values from the app's palette, so both themes follow. Meaning first: pass
 * `var(--s-completed)` and friends when a series is a state; these are for series with none.
 * @public
 */
export const SERIES_COLORS: readonly string[] = [
  'var(--accent)',
  'var(--s-completed)',
  'var(--s-resolved)',
  'var(--behind)',
  'var(--crit)',
  'var(--muted)',
];

/**
 * A team's colour: the Roadmap lanes' (`.ln-t0`..`.ln-t5` in lanes.css), by the team's position
 * in the snapshot's teams, so a team has the same colour in every view.
 */
export const TEAM_COLORS: readonly string[] = [
  'var(--accent)',
  'var(--forecast)',
  'var(--s-resolved)',
  'var(--behind)',
  'var(--s-completed)',
  'var(--late)',
];

/** A value axis from 0 (or `min`) up to `max`, rounded to nice ticks; `size` px, zero at the bottom. */
export function linearScale(max: number, size: number, min = 0): ScaleLinear<number, number> {
  return scaleLinear()
    .domain([min, max > min ? max : min + 1])
    .range([size, 0])
    .nice(4);
}

/** A band axis over `keys`, `width` px. */
export function bandScale(keys: readonly string[], width: number, padding = 0.3): ScaleBand<string> {
  return scaleBand<string>()
    .domain([...keys])
    .range([0, width])
    .padding(padding);
}

/**
 * A time axis over `[start, end]`, `width` px.
 * @public
 */
export function timeScale(start: Date, end: Date, width: number): ScaleTime<number, number> {
  return scaleTime().domain([start, end]).range([0, width]);
}

/**
 * Local midnights from the first at or after `start` to `end`, every `step` days. Counted in calendar
 * days from the first one (not by day of the month, as d3's `timeDay.every` does), so the spacing
 * holds across a month's end. Never two on a day; `start` itself when no midnight falls in the range.
 */
function midnights(start: Date, end: Date, step: number): Date[] {
  const first = timeDay.ceil(start);
  const out: Date[] = [];
  for (let d = first; d.getTime() <= end.getTime(); d = timeDay.offset(d, step)) out.push(d);
  return out.length > 0 || end.getTime() < start.getTime() ? out : [start];
}

/**
 * Day ticks over `[start, end]`: every day, or every n-th day so there are at most `max`.
 * @public
 */
export function dayTicks(start: Date, end: Date, max: number): Date[] {
  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY));
  const step = Math.max(1, Math.ceil((days + 1) / Math.max(1, max)));
  return midnights(start, end, step);
}

/** The steps a time axis' ticks may take, in days; past the last, multiples of it. */
const DAY_STEPS = [1, 2, 3, 7, 14, 28];

/**
 * Ticks of a time axis over `[start, end]`, `width` px: local midnights, at most one per day, a
 * step of 1, 2, 3, 7, 14 or 28 days (then multiples of 28) so that labels `labelWidth` px wide
 * (with their gap) do not touch.
 */
export function timeTicks(start: Date, end: Date, width: number, labelWidth: number): Date[] {
  const days = (end.getTime() - start.getTime()) / DAY;
  const need = days > 0 && width > 0 ? labelWidth / (width / days) : 1;
  const last = DAY_STEPS[DAY_STEPS.length - 1] as number;
  const step = DAY_STEPS.find((d) => d >= need) ?? Math.ceil(need / last) * last;
  return midnights(start, end, step);
}

/**
 * Which of the labels centred at `xs` (ascending) to show, so none overlaps the one shown before it:
 * `widths[i]` px wide, at least `gap` px apart.
 */
export function thinLabels(xs: readonly number[], widths: readonly number[], gap = 6): boolean[] {
  let edge = -Infinity;
  return xs.map((x, i) => {
    const half = (widths[i] ?? 0) / 2;
    if (x - half < edge + gap) return false;
    edge = x + half;
    return true;
  });
}

export interface BarRow {
  /** One value per series. */
  values: readonly number[];
}

export interface Bar {
  row: number;
  series: number;
  value: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Rectangles for rows of values on a band axis: side by side (`grouped`) or on top of each other
 * (`stacked`). Negative values count as 0. `y` is the value scale.
 */
export function barsLayout(
  rows: readonly BarRow[],
  keys: readonly string[],
  x: ScaleBand<string>,
  y: ScaleLinear<number, number>,
  mode: 'grouped' | 'stacked',
): Bar[] {
  const out: Bar[] = [];
  const base = y(0);
  rows.forEach((row, r) => {
    const left = x(keys[r] ?? '') ?? 0;
    const n = row.values.length;
    const inner = scaleBand<number>()
      .domain(row.values.map((_, i) => i))
      .range([0, x.bandwidth()])
      .padding(n > 1 ? 0.1 : 0);
    let acc = 0;
    row.values.forEach((raw, series) => {
      const value = Math.max(0, raw);
      if (mode === 'grouped') {
        const top = y(value);
        out.push({
          row: r,
          series,
          value,
          x: left + (inner(series) ?? 0),
          y: top,
          width: inner.bandwidth(),
          height: base - top,
        });
      } else {
        const top = y(acc + value);
        out.push({ row: r, series, value, x: left, y: top, width: x.bandwidth(), height: y(acc) - top });
        acc += value;
      }
    });
  });
  return out;
}

/** Show every n-th of evenly spaced labels, so that labels `labelWidth` px wide, `step` px apart, do not collide. */
export function labelEvery(step: number, labelWidth: number): number {
  return step <= 0 ? 1 : Math.max(1, Math.ceil(labelWidth / step));
}

/** `text` cut to `max` characters, with an ellipsis. */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * Where a tooltip of `tip` px goes for an anchor point inside `bounds`: centred above the anchor,
 * below it when there is no room above, kept inside the bounds sideways.
 */
export function placeTip(
  anchor: { x: number; y: number },
  tip: { width: number; height: number },
  bounds: { width: number; height: number },
  gap = 10,
): { left: number; top: number } {
  const left = Math.min(Math.max(0, anchor.x - tip.width / 2), Math.max(0, bounds.width - tip.width));
  let top = anchor.y - tip.height - gap;
  if (top < 0) top = Math.min(anchor.y + gap, Math.max(0, bounds.height - tip.height));
  return { left, top };
}
