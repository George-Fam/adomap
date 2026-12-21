/** Marks as components: line, area, stacked area, bar, dots and reference lines. Colours are CSS values (`var(--…)`). */
import type { ReactNode, SVGProps } from 'react';
import type { ScaleLinear } from 'd3-scale';
import { area, curveLinear, curveMonotoneX, curveStepAfter, line, stack } from 'd3-shape';
import type { Bar } from './layout';

export interface Point {
  x: number;
  y: number;
}

type Curve = 'linear' | 'monotone' | 'step';

const CURVES = { linear: curveLinear, monotone: curveMonotoneX, step: curveStepAfter };

type Extra<E extends SVGElement> = Omit<SVGProps<E>, 'ref'>;

/** One bar's rectangle (see `barsLayout`); `rest` adds classes, a tooltip's props... */
export function BarRect({ bar: b, fill, className: cls, ...rest }: { bar: Bar; fill: string } & Extra<SVGRectElement>) {
  return (
    <rect
      className={cls ? `chart-bar ${cls}` : 'chart-bar'}
      x={b.x}
      y={b.y}
      width={b.width}
      height={Math.max(0, b.height)}
      rx={Math.min(2, b.width / 2)}
      fill={fill}
      {...rest}
    />
  );
}

/** A line through `points`. `dashed` for ideal and forecast lines. */
export function Line(props: {
  points: readonly Point[];
  color: string;
  dashed?: boolean;
  width?: number;
  curve?: Curve;
  className?: string;
}) {
  const d = line<Point>()
    .x((p) => p.x)
    .y((p) => p.y)
    .curve(CURVES[props.curve ?? 'linear'])(props.points as Point[]);
  const cls = props.dashed ? 'chart-line chart-dashed' : 'chart-line';
  return (
    <path
      className={props.className ? `${cls} ${props.className}` : cls}
      d={d ?? ''}
      stroke={props.color}
      strokeWidth={props.width ?? 2}
    />
  );
}

type Edge = { x: number; y0: number; y1: number };

/** The area between `y0` and `y1`, filled with `color` at low opacity (or `opacity`). */
export function Area(props: { points: readonly Edge[]; color: string; curve?: Curve; opacity?: number }) {
  const d = area<Edge>()
    .x((p) => p.x)
    .y0((p) => p.y0)
    .y1((p) => p.y1)
    .curve(CURVES[props.curve ?? 'linear'])(props.points as Edge[]);
  return (
    <path
      className="chart-area"
      d={d ?? ''}
      fill={props.color}
      style={props.opacity === undefined ? undefined : { fillOpacity: String(props.opacity) }}
    />
  );
}

/** Stacked areas: `series[k].values[i]` at `xs[i]` (px), on the value scale `y`; the first series at the bottom. */
export function StackedArea(props: {
  xs: readonly number[];
  series: readonly { color: string; values: readonly number[] }[];
  y: ScaleLinear<number, number>;
  curve?: Curve;
}) {
  const { xs, series, y } = props;
  const rows = xs.map((_, i) => series.map((k) => Math.max(0, k.values[i] ?? 0)));
  const layers = stack<number[], number>()
    .keys(series.map((_, k) => k))
    .value((row, k) => row[k] ?? 0)(rows);
  return (
    <>
      {layers.map((layer, k) => (
        <Area
          key={k}
          points={layer.map((p, i) => ({ x: xs[i] ?? 0, y0: y(p[0]), y1: y(p[1]) }))}
          color={series[k]?.color ?? 'var(--muted)'}
          curve={props.curve ?? 'linear'}
        />
      ))}
    </>
  );
}

/** A horizontal reference line at pixel `y`, `width` px long, labelled above its right end when `label` is given. */
export function RefLine(props: { y: number; width: number; label?: string; color: string; dashed?: boolean }) {
  return (
    <g className="chart-ref">
      <line
        className={props.dashed === false ? 'chart-ref-line' : 'chart-ref-line chart-dashed'}
        x1={0}
        x2={props.width}
        y1={props.y}
        y2={props.y}
        stroke={props.color}
      />
      {props.label && (
        <text className="chart-ref-label" x={props.width} y={props.y - 5} textAnchor="end" fill={props.color}>
          {props.label}
        </text>
      )}
    </g>
  );
}

/** A round marker on a line or area; `rest` adds a tooltip's props. */
export function Dot({
  at,
  color,
  r = 3.5,
  ...rest
}: { at: Point; color: string; r?: number } & Extra<SVGCircleElement>) {
  return <circle className="chart-dot" cx={at.x} cy={at.y} r={r} fill={color} {...rest} />;
}

/**
 * A vertical rule (now, a forecast outcome) at pixel `x`, the plot's `height` tall, with its label
 * above the plot when `label` is given; `anchor` aligns the label (default `middle`). `children` go
 * first in the group (a wider target), `rest` adds a tooltip's props.
 */
export function VRule({
  x,
  height,
  color,
  label,
  dashed,
  anchor,
  children,
  ...rest
}: {
  x: number;
  height: number;
  color: string;
  label?: string;
  dashed?: boolean;
  anchor?: 'start' | 'middle' | 'end';
  children?: ReactNode;
} & Extra<SVGGElement>) {
  return (
    <g className="chart-ref" {...rest}>
      {children}
      <line
        className={dashed === false ? 'chart-ref-line' : 'chart-ref-line chart-dashed'}
        x1={x}
        x2={x}
        y1={0}
        y2={height}
        stroke={color}
      />
      {label && (
        <text className="chart-ref-label" x={x} y={-6} textAnchor={anchor ?? 'middle'} fill={color}>
          {label}
        </text>
      )}
    </g>
  );
}
