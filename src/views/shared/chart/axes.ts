import type { ScaleBand, ScaleLinear, ScaleTime } from 'd3-scale';
import { formatNumber, labelEvery, thinLabels, timeTicks, truncate } from './layout';
import { s } from './svg';

type XScale = ScaleBand<string> | ScaleLinear<number, number> | ScaleTime<number, number>;

export interface AxisOptions {
  /** Tick label for a value. Default: numbers as `12` or `12.5`, dates as `3 Feb`. */
  format?: (value: number) => string;
  /** About how many ticks on a linear axis. A time axis picks its own: days apart enough for their labels. */
  ticks?: number;
  /** Explicit tick values on a continuous axis (for example `dayTicks`). */
  tickValues?: readonly number[];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** About how wide a caption character is (12px labels), in px. */
const CHAR = 7.2;
/** A date label ("30 Sep") with room around it, in px. */
const DATE_LABEL = 6 * CHAR + 12;

function dayLabel(v: number | Date): string {
  const d = new Date(v);
  return `${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}`;
}

/** The x axis along the bottom of the plot (`height` px tall): band, linear or time scale. */
export function axisBottom(g: SVGElement, scale: XScale, height: number, opts: AxisOptions = {}): void {
  const axis = s('g', { class: 'chart-axis chart-axis-x', transform: `translate(0,${height})` });
  const [x0, x1] = scale.range() as [number, number];
  axis.append(s('line', { class: 'chart-axis-line', x1: x0, x2: x1, y1: 0, y2: 0 }));
  const tick = (cx: number, label: string | null): void => {
    axis.append(s('line', { class: 'chart-tick-mark', x1: cx, x2: cx, y1: 0, y2: 4 }));
    if (label) axis.append(s('text', { class: 'chart-tick', x: cx, y: 18, 'text-anchor': 'middle' }, label));
  };
  if ('bandwidth' in scale) {
    const keys = scale.domain();
    const longest = Math.max(1, ...keys.map((k) => Math.min(k.length, 14)));
    const every = labelEvery(scale.step(), longest * CHAR + 8);
    const max = Math.max(3, Math.floor((scale.step() * every - 8) / CHAR));
    keys.forEach((k, i) => {
      if (i % every === 0) tick((scale(k) ?? 0) + scale.bandwidth() / 2, truncate(k, max));
    });
  } else {
    const [d0, d1] = scale.domain();
    const time = d0 instanceof Date && d1 instanceof Date;
    const values =
      opts.tickValues ??
      (time ? timeTicks(d0, d1, Math.abs(x1 - x0), DATE_LABEL) : scale.ticks(opts.ticks ?? 6)).map(Number);
    const fmt = opts.format ?? (time ? dayLabel : formatNumber);
    // Labels that would overlap the one before are left out (their tick marks stay).
    const labels = values.map(fmt);
    const xs = values.map((v) => scale(v));
    const shown = thinLabels(
      xs,
      labels.map((l) => l.length * CHAR),
    );
    values.forEach((_, i) => tick(xs[i] ?? 0, shown[i] ? (labels[i] ?? '') : null));
  }
  g.append(axis);
}

/** The value axis on the left, with horizontal grid lines `width` px across the plot. */
export function axisLeft(
  g: SVGElement,
  scale: ScaleLinear<number, number>,
  width: number,
  opts: AxisOptions & { grid?: boolean; unit?: string } = {},
): void {
  const axis = s('g', { class: 'chart-axis chart-axis-y' });
  const fmt = opts.format ?? formatNumber;
  for (const v of opts.tickValues ?? scale.ticks(opts.ticks ?? 4)) {
    const y = scale(v);
    if (opts.grid !== false || v === 0) {
      axis.append(s('line', { class: v === 0 ? 'chart-axis-line' : 'chart-grid', x1: 0, x2: width, y1: y, y2: y }));
    }
    axis.append(s('text', { class: 'chart-tick', x: -8, y, dy: '0.32em', 'text-anchor': 'end' }, fmt(v)));
  }
  if (opts.unit) axis.append(s('text', { class: 'chart-unit', x: 0, y: -12, 'text-anchor': 'start' }, opts.unit));
  g.append(axis);
}
