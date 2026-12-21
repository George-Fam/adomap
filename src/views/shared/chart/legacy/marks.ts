/** Marks: bars, line, area, stacked area, dots and a reference line. Colours are CSS values (`var(--…)`). */
import type { ScaleLinear } from 'd3-scale';
import { area, curveLinear, curveMonotoneX, curveStepAfter, line, stack } from 'd3-shape';
import type { Bar } from '../layout';
import { s } from '../svg';

export interface Point {
  x: number;
  y: number;
}

export type Curve = 'linear' | 'monotone' | 'step';

const CURVES = { linear: curveLinear, monotone: curveMonotoneX, step: curveStepAfter };

/**
 * One rectangle per bar (see `barsLayout`), drawn into `g` and returned in order so the caller can
 * add a tooltip or a click. `color` picks a bar's colour.
 */
export function drawBars(g: SVGElement, bars: readonly Bar[], color: (bar: Bar) => string): SVGRectElement[] {
  return bars.map((b) => {
    const r = s('rect', {
      class: 'chart-bar',
      x: b.x,
      y: b.y,
      width: b.width,
      height: Math.max(0, b.height),
      rx: Math.min(2, b.width / 2),
      fill: color(b),
    });
    g.append(r);
    return r;
  });
}

/**
 * A line through `points`. `dashed` for ideal and forecast lines.
 * @public
 */
export function drawLine(
  g: SVGElement,
  points: readonly Point[],
  o: { color: string; dashed?: boolean; width?: number; curve?: Curve },
): SVGPathElement {
  const d = line<Point>()
    .x((p) => p.x)
    .y((p) => p.y)
    .curve(CURVES[o.curve ?? 'linear'])(points as Point[]);
  const path = s('path', {
    class: o.dashed ? 'chart-line chart-dashed' : 'chart-line',
    d: d ?? '',
    stroke: o.color,
    'stroke-width': o.width ?? 2,
  });
  g.append(path);
  return path;
}

/**
 * The area between `y0` and `y1` over `xs`, filled with `color` at low opacity (or `opacity`): an
 * area down to the axis, or a band (a forecast range) between two edges.
 * @public
 */
export function drawArea(
  g: SVGElement,
  points: readonly { x: number; y0: number; y1: number }[],
  o: { color: string; curve?: Curve; opacity?: number },
): SVGPathElement {
  const d = area<{ x: number; y0: number; y1: number }>()
    .x((p) => p.x)
    .y0((p) => p.y0)
    .y1((p) => p.y1)
    .curve(CURVES[o.curve ?? 'linear'])(points as { x: number; y0: number; y1: number }[]);
  const path = s('path', { class: 'chart-area', d: d ?? '', fill: o.color });
  if (o.opacity !== undefined) path.style.fillOpacity = String(o.opacity);
  g.append(path);
  return path;
}

/**
 * Stacked areas: `series[k].values[i]` is the value of series k at `xs[i]` (pixels); `y` is the
 * value scale. Series stack in the given order, the first at the bottom. Returns one path per series.
 * @public
 */
export function drawStackedArea(
  g: SVGElement,
  xs: readonly number[],
  series: readonly { color: string; values: readonly number[] }[],
  y: ScaleLinear<number, number>,
  curve: Curve = 'linear',
): SVGPathElement[] {
  const rows = xs.map((_, i) => series.map((k) => Math.max(0, k.values[i] ?? 0)));
  const layers = stack<number[], number>()
    .keys(series.map((_, k) => k))
    .value((row, k) => row[k] ?? 0)(rows);
  return layers.map((layer, k) =>
    drawArea(
      g,
      layer.map((p, i) => ({ x: xs[i] ?? 0, y0: y(p[0]), y1: y(p[1]) })),
      { color: series[k]?.color ?? 'var(--muted)', curve },
    ),
  );
}

/**
 * Round markers on a line or area, returned so the caller can add a tooltip.
 * @public
 */
export function drawDots(g: SVGElement, points: readonly Point[], color: string, r = 3.5): SVGCircleElement[] {
  return points.map((p) => {
    const c = s('circle', { class: 'chart-dot', cx: p.x, cy: p.y, r, fill: color });
    g.append(c);
    return c;
  });
}

/**
 * A horizontal reference line (average, ideal, target) at pixel `y`, `width` px long, with its label
 * above the right end when `label` is given (a chart whose bars reach the right edge keeps it in the legend).
 */
export function drawRefLine(
  g: SVGElement,
  o: { y: number; width: number; label?: string; color: string; dashed?: boolean },
): SVGGElement {
  const ref = s(
    'g',
    { class: 'chart-ref' },
    s('line', {
      class: o.dashed === false ? 'chart-ref-line' : 'chart-ref-line chart-dashed',
      x1: 0,
      x2: o.width,
      y1: o.y,
      y2: o.y,
      stroke: o.color,
    }),
  );
  if (o.label) {
    ref.append(
      s('text', { class: 'chart-ref-label', x: o.width, y: o.y - 5, 'text-anchor': 'end', fill: o.color }, o.label),
    );
  }
  g.append(ref);
  return ref;
}

/**
 * A vertical rule (now, a forecast outcome) at pixel `x`, the plot's `height` tall, with its label
 * above the plot when `label` is given; `anchor` aligns the label (default `middle`).
 * @public
 */
export function drawVRule(
  g: SVGElement,
  o: {
    x: number;
    height: number;
    color: string;
    label?: string;
    dashed?: boolean;
    anchor?: 'start' | 'middle' | 'end';
  },
): SVGGElement {
  const rule = s(
    'g',
    { class: 'chart-ref' },
    s('line', {
      class: o.dashed === false ? 'chart-ref-line' : 'chart-ref-line chart-dashed',
      x1: o.x,
      x2: o.x,
      y1: 0,
      y2: o.height,
      stroke: o.color,
    }),
  );
  if (o.label) {
    rule.append(
      s(
        'text',
        { class: 'chart-ref-label', x: o.x, y: -6, 'text-anchor': o.anchor ?? 'middle', fill: o.color },
        o.label,
      ),
    );
  }
  g.append(rule);
  return rule;
}
