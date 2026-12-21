import type { ScaleBand, ScaleLinear, ScaleTime } from 'd3-scale';
import { Fragment } from 'react';
import { dayMonth } from '../format';
import { formatNumber, labelEvery, thinLabels, timeTicks, truncate } from './layout';

type XScale = ScaleBand<string> | ScaleLinear<number, number> | ScaleTime<number, number>;

interface AxisOptions {
  /** Tick label for a value. Default: numbers as `12` or `12.5`, dates as `3 Feb`. */
  format?: (value: number) => string;
  /** About how many ticks on a linear axis. A time axis picks its own: days apart enough for their labels. */
  ticks?: number;
  /** Explicit tick values on a continuous axis (for example `dayTicks`). */
  tickValues?: readonly number[];
}

/** About how wide a caption character is (12px labels), in px. */
const CHAR = 7.2;
/** A date label ("30 Sep") with room around it, in px. */
const DATE_LABEL = 6 * CHAR + 12;

function dayLabel(v: number | Date): string {
  return dayMonth(new Date(v));
}

/** The ticks of a bottom axis: x in px and the label (null: a mark without a label). */
function bottomTicks(scale: XScale, opts: AxisOptions): Array<[number, string | null]> {
  if ('bandwidth' in scale) {
    const keys = scale.domain();
    const longest = Math.max(1, ...keys.map((k) => Math.min(k.length, 14)));
    const every = labelEvery(scale.step(), longest * CHAR + 8);
    const max = Math.max(3, Math.floor((scale.step() * every - 8) / CHAR));
    return keys
      .filter((_, i) => i % every === 0)
      .map((k) => [(scale(k) ?? 0) + scale.bandwidth() / 2, truncate(k, max)]);
  }
  const [x0, x1] = scale.range() as [number, number];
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
  return values.map((_, i) => [xs[i] ?? 0, shown[i] ? (labels[i] ?? '') : null]);
}

/** The x axis along the bottom of the plot (`height` px tall): band, linear or time scale. */
export function AxisBottom(props: { scale: XScale; height: number } & AxisOptions) {
  const [x0, x1] = props.scale.range() as [number, number];
  return (
    <g className="chart-axis chart-axis-x" transform={`translate(0,${props.height})`}>
      <line className="chart-axis-line" x1={x0} x2={x1} y1={0} y2={0} />
      {bottomTicks(props.scale, props).map(([cx, label], i) => (
        <Fragment key={i}>
          <line className="chart-tick-mark" x1={cx} x2={cx} y1={0} y2={4} />
          {label && (
            <text className="chart-tick" x={cx} y={18} textAnchor="middle">
              {label}
            </text>
          )}
        </Fragment>
      ))}
    </g>
  );
}

/** The value axis on the left, with horizontal grid lines `width` px across the plot. */
export function AxisLeft(
  props: { scale: ScaleLinear<number, number>; width: number; grid?: boolean; unit?: string } & AxisOptions,
) {
  const { scale, width } = props;
  const fmt = props.format ?? formatNumber;
  return (
    <g className="chart-axis chart-axis-y">
      {(props.tickValues ?? scale.ticks(props.ticks ?? 4)).map((v) => {
        const y = scale(v);
        return (
          <Fragment key={v}>
            {(props.grid !== false || v === 0) && (
              <line className={v === 0 ? 'chart-axis-line' : 'chart-grid'} x1={0} x2={width} y1={y} y2={y} />
            )}
            <text className="chart-tick" x={-8} y={y} dy="0.32em" textAnchor="end">
              {fmt(v)}
            </text>
          </Fragment>
        );
      })}
      {props.unit && (
        <text className="chart-unit" x={0} y={-12} textAnchor="start">
          {props.unit}
        </text>
      )}
    </g>
  );
}
