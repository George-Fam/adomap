import { scaleBand, scaleLinear, scaleTime, type ScaleBand, type ScaleLinear, type ScaleTime } from 'd3-scale';
import { timeDay } from 'd3-time';
import { DAY } from '../../../domain/sprints';

export { formatNumber } from '../../../domain/pace/stats';

/** @public */
export const SERIES_COLORS: readonly string[] = [
  'var(--accent)',
  'var(--s-completed)',
  'var(--s-resolved)',
  'var(--behind)',
  'var(--crit)',
  'var(--muted)',
];

// Matches .ln-t0..ln-t5 in lanes.css so each team keeps one colour across views.
export const TEAM_COLORS: readonly string[] = [
  'var(--accent)',
  'var(--forecast)',
  'var(--s-resolved)',
  'var(--behind)',
  'var(--s-completed)',
  'var(--late)',
];

export function linearScale(max: number, size: number, min = 0): ScaleLinear<number, number> {
  return scaleLinear()
    .domain([min, max > min ? max : min + 1])
    .range([size, 0])
    .nice(4);
}

export function bandScale(keys: readonly string[], width: number, padding = 0.3): ScaleBand<string> {
  return scaleBand<string>()
    .domain([...keys])
    .range([0, width])
    .padding(padding);
}

/** @public */
export function timeScale(start: Date, end: Date, width: number): ScaleTime<number, number> {
  return scaleTime().domain([start, end]).range([0, width]);
}

// Step by calendar days from the first midnight (not d3 timeDay.every, which resets at month boundaries).
function midnights(start: Date, end: Date, step: number): Date[] {
  const first = timeDay.ceil(start);
  const out: Date[] = [];
  for (let d = first; d.getTime() <= end.getTime(); d = timeDay.offset(d, step)) out.push(d);
  return out.length > 0 || end.getTime() < start.getTime() ? out : [start];
}

/** @public */
export function dayTicks(start: Date, end: Date, max: number): Date[] {
  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY));
  const step = Math.max(1, Math.ceil((days + 1) / Math.max(1, max)));
  return midnights(start, end, step);
}

const DAY_STEPS = [1, 2, 3, 7, 14, 28];

export function timeTicks(start: Date, end: Date, width: number, labelWidth: number): Date[] {
  const days = (end.getTime() - start.getTime()) / DAY;
  const need = days > 0 && width > 0 ? labelWidth / (width / days) : 1;
  const last = DAY_STEPS[DAY_STEPS.length - 1] as number;
  const step = DAY_STEPS.find((d) => d >= need) ?? Math.ceil(need / last) * last;
  return midnights(start, end, step);
}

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

export function labelEvery(step: number, labelWidth: number): number {
  return step <= 0 ? 1 : Math.max(1, Math.ceil(labelWidth / step));
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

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
